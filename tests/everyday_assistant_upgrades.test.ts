import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  getEffectiveUserTemporalProfile,
  isWithinQuietHours,
  saveUserTemporalProfile
} from '../temporal_context.js';
import { runProactiveScheduledTriggers } from '../autonomous_executive.js';
import { findContacts, upsertContact } from '../communications_engine.js';
import {
  addItemsToEverydayList,
  clearCompletedEverydayListItems,
  deleteEverydayList,
  getEverydayList,
  listAllEverydayLists,
  removeItemFromEverydayList,
  resetEverydayList,
  setEverydayListItemDone
} from '../everyday_lists.js';
import {
  applyQuickReminderReplyAction,
  createReminder,
  parseQuickReminderAction,
  updateReminderStatus
} from '../reminders_engine.js';
import { isKnownClassifiedTool } from '../permission_policy_evaluator.js';
import { dispatchCompanionChatTool, getDeclaredToolCatalog } from '../larua_control_bridge.js';

function withTempBaseDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-everyday-'));
  return Promise.resolve(fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('routine preferences persist and enforce overnight quiet hours + morningBriefHour', async () => {
  await withTempBaseDir((baseDir) => {
    saveUserTemporalProfile(
      {
        timezone: 'UTC',
        utcOffsetMinutes: 0,
        routinePreferences: {
          quietHoursEnabled: true,
          quietHoursStartHour: 22,
          quietHoursEndHour: 7,
          morningBriefHour: 8,
          morningBriefMinute: 30,
          replyVerbosity: 'terse'
        },
        source: 'test'
      },
      baseDir
    );

    const eff = getEffectiveUserTemporalProfile({ customBaseDir: baseDir });
    assert.equal(eff.routinePreferences.quietHoursEnabled, true);
    assert.equal(eff.routinePreferences.quietHoursStartHour, 22);
    assert.equal(eff.routinePreferences.quietHoursEndHour, 7);
    assert.equal(eff.routinePreferences.morningBriefHour, 8);
    assert.equal(eff.routinePreferences.morningBriefMinute, 30);
    assert.equal(eff.routinePreferences.replyVerbosity, 'terse');

    // 23:00 UTC -> quiet hours active (overnight wrap)
    const lateNightMs = Date.UTC(2026, 11, 21, 23, 0, 0);
    assert.equal(isWithinQuietHours(lateNightMs, { customBaseDir: baseDir }), true);

    // 06:30 UTC -> still quiet hours
    const earlyMorningMs = Date.UTC(2026, 11, 22, 6, 30, 0);
    assert.equal(isWithinQuietHours(earlyMorningMs, { customBaseDir: baseDir }), true);

    // 09:00 UTC -> outside quiet hours
    const dayMs = Date.UTC(2026, 11, 22, 9, 0, 0);
    assert.equal(isWithinQuietHours(dayMs, { customBaseDir: baseDir }), false);

    // Create a reminder due within 30 min of lateNightMs so quiet_schedule_checkin has findings
    createReminder({
      title: 'Late check-in',
      dueAt: new Date(lateNightMs + 30 * 60_000).toISOString(),
      timezone: 'UTC',
      customBaseDir: baseDir
    });

    // At 23:00 UTC, non-critical alert must be deferred during quiet hours
    const quietRun = runProactiveScheduledTriggers({
      nowMs: lateNightMs,
      customBaseDir: baseDir,
      includeTriggers: ['quiet_schedule_checkin']
    });
    assert.equal(quietRun.surfacedNoticesCount, 0);
    assert.equal(quietRun.outcomes[0]?.needsAttention, true);
    assert.equal(quietRun.outcomes[0]?.surfaced, false);
    assert.match(quietRun.outcomes[0]?.summary || '', /quiet hours/i);

    // At 07:30 UTC, morning_scan must wait for custom morningBriefHour=8
    const beforeMorning = Date.UTC(2026, 11, 22, 7, 30, 0);
    const waitingRun = runProactiveScheduledTriggers({
      nowMs: beforeMorning,
      customBaseDir: baseDir,
      includeTriggers: ['morning_scan']
    });
    assert.equal(waitingRun.outcomes[0]?.skippedWindow, true);
    assert.match(waitingRun.outcomes[0]?.summary || '', /08:30/);
  });
});

test('contacts support nickname and importantDates merge and search', async () => {
  await withTempBaseDir((baseDir) => {
    upsertContact(
      {
        name: 'Sarah Jenkins',
        nickname: 'Sis',
        relationship: 'sister',
        email: 'sarah@example.com',
        importantDates: [{ label: 'Birthday', date: '05-14' }]
      },
      baseDir
    );

    const updated = upsertContact(
      {
        email: 'sarah@example.com',
        importantDates: [{ label: 'Anniversary', date: '09-02' }]
      },
      baseDir
    );

    assert.equal(updated.nickname, 'Sis');
    assert.equal(updated.importantDates?.length, 2);

    const byNick = findContacts('sis', baseDir);
    assert.equal(byNick.length, 1);
    assert.equal(byNick[0].name, 'Sarah Jenkins');

    const byDateLabel = findContacts('birthday', baseDir);
    assert.equal(byDateLabel.length, 1);
    assert.equal(byDateLabel[0].emails[0], 'sarah@example.com');
  });
});

test('everyday lists lifecycle handles add, dedup, check/uncheck, secret redaction, clear, reset, delete', async () => {
  await withTempBaseDir((baseDir) => {
    const added = addItemsToEverydayList(
      'Groceries',
      ['Milk', 'milk', 'Eggs', 'key sk-1234567890abcdefghijklmnop'],
      { customBaseDir: baseDir }
    );
    assert.equal(added.addedCount, 3);
    assert.equal(added.list.category, 'groceries');
    assert.equal(
      added.list.items.some((i) => i.text.includes('sk-1234567890abcdefghijklmnop')),
      false
    );

    const checked = setEverydayListItemDone('groceries', 'milk', true, baseDir);
    assert.equal(checked.updatedItem?.done, true);

    const unchecked = setEverydayListItemDone('groceries', 'milk', false, baseDir);
    assert.equal(unchecked.updatedItem?.done, false);

    setEverydayListItemDone('groceries', 'eggs', true, baseDir);
    const cleared = clearCompletedEverydayListItems('groceries', baseDir);
    assert.equal(cleared.clearedCount, 1);

    setEverydayListItemDone('groceries', 'milk', true, baseDir);
    const reset = resetEverydayList('groceries', baseDir);
    assert.equal(reset?.items.every((i) => !i.done), true);

    const removed = removeItemFromEverydayList('groceries', 'Milk', baseDir);
    assert.equal(removed.removed, true);

    assert.equal(listAllEverydayLists(baseDir).length, 1);
    assert.ok(getEverydayList('groceries', baseDir));
    assert.equal(deleteEverydayList('groceries', baseDir), true);
    assert.equal(listAllEverydayLists(baseDir).length, 0);
  });
});

test('quick reminder reply parser and action executor handle done, snooze, tomorrow, dismiss', async () => {
  assert.deepEqual(parseQuickReminderAction('done'), { kind: 'complete' });
  assert.deepEqual(parseQuickReminderAction('Got it done!'), { kind: 'complete' });
  assert.deepEqual(parseQuickReminderAction('dismiss'), { kind: 'dismiss' });
  assert.deepEqual(parseQuickReminderAction('snooze 2 hours'), { kind: 'snooze', minutes: 120, label: '2h' });
  assert.deepEqual(parseQuickReminderAction('snooze 30m'), { kind: 'snooze', minutes: 30, label: '30m' });
  assert.deepEqual(parseQuickReminderAction('push to tomorrow'), { kind: 'snooze', minutes: 1440, label: 'tomorrow' });
  assert.deepEqual(parseQuickReminderAction('later'), { kind: 'snooze', minutes: 30, label: '30m' });
  assert.equal(parseQuickReminderAction('remind me tomorrow to buy paint'), null);

  await withTempBaseDir((baseDir) => {
    const { reminder } = createReminder({
      title: 'Call dentist',
      dueAt: new Date(Date.now() - 60_000).toISOString(),
      timezone: 'UTC',
      customBaseDir: baseDir
    });
    updateReminderStatus(reminder.id, 'triggered', baseDir);

    const snoozed = applyQuickReminderReplyAction('snooze 2 hours', { customBaseDir: baseDir });
    assert.equal(snoozed.handled, true);
    assert.equal(snoozed.reminder?.status, 'pending');
    assert.equal(snoozed.reminder?.snoozeCount, 1);

    const completed = applyQuickReminderReplyAction('done', {
      reminderId: reminder.id,
      customBaseDir: baseDir
    });
    assert.equal(completed.handled, true);
    assert.equal(completed.reminder?.status, 'completed');
  });
});

test('new chat tools are registered in policy + catalog and dispatch cleanly', async () => {
  const newTools = [
    'larua_manage_list',
    'larua_routine_preferences',
    'larua_proactive_triggers',
    'larua_run_worker_swarm',
    'larua_run_sandbox'
  ];

  const catalogNames = new Set(getDeclaredToolCatalog().map((t) => t.name));
  for (const name of newTools) {
    assert.equal(isKnownClassifiedTool(name), true, `${name} must be classified in permission_policy_evaluator`);
    assert.equal(catalogNames.has(name), true, `${name} must be exposed in getDeclaredToolCatalog()`);
  }

  await withTempBaseDir(async (baseDir) => {
    const addRes = await dispatchCompanionChatTool(
      'larua_manage_list',
      { action: 'add', listName: 'Errands', items: ['Drop off mail', 'Pick up prescription'] },
      { customBaseDir: baseDir, authorizedByUser: true }
    );
    assert.equal(addRes.success, true);
    assert.equal(addRes.data?.addedCount, 2);

    const prefRes = await dispatchCompanionChatTool(
      'larua_routine_preferences',
      {
        action: 'update',
        quietHoursEnabled: true,
        quietHoursStartHour: 23,
        quietHoursEndHour: 6,
        morningBriefHour: 7,
        replyVerbosity: 'terse'
      },
      { customBaseDir: baseDir, authorizedByUser: true }
    );
    assert.equal(prefRes.success, true);
    assert.equal(prefRes.data?.routinePreferences?.quietHoursStartHour, 23);
    assert.equal(prefRes.data?.routinePreferences?.replyVerbosity, 'terse');
  });
});
