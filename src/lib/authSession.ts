let inMemorySessionId = '';

export function getInMemorySessionId(): string {
  return inMemorySessionId;
}

export function setInMemorySessionId(sessionId: string): void {
  inMemorySessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
}
