import { SpecialistId } from '../types';

export interface SpecialistProfile {
  id: SpecialistId;
  name: string;
  shortName: string;
  tagline: string;
  badgeClass: string;
  accentTextClass: string;
}

export const SPECIALIST_PROFILES: SpecialistProfile[] = [
  {
    id: 'general',
    name: 'Larua Core',
    shortName: 'Core',
    tagline: 'Balanced autonomous reasoning, synthesis, and tool execution',
    badgeClass: 'bg-purple-500/15 border-purple-500/30 text-purple-200',
    accentTextClass: 'text-purple-400',
  },
  {
    id: 'architect',
    name: 'Systems & Code',
    shortName: 'Code',
    tagline: 'Production architecture, typed code, debugging, and refactors',
    badgeClass: 'bg-sky-500/15 border-sky-500/30 text-sky-200',
    accentTextClass: 'text-sky-400',
  },
  {
    id: 'research',
    name: 'Deep Research',
    shortName: 'Research',
    tagline: 'Evidence-first synthesis, web grounding, and multi-source verification',
    badgeClass: 'bg-emerald-500/15 border-emerald-500/30 text-emerald-200',
    accentTextClass: 'text-emerald-400',
  },
  {
    id: 'analyst',
    name: 'Document Analyst',
    shortName: 'Analyst',
    tagline: 'Structured extraction across files, codebases, PDFs, and media',
    badgeClass: 'bg-amber-500/15 border-amber-500/30 text-amber-200',
    accentTextClass: 'text-amber-400',
  },
  {
    id: 'creative',
    name: 'Creative Studio',
    shortName: 'Creative',
    tagline: 'Clear writing, product narratives, specifications, and ideation',
    badgeClass: 'bg-pink-500/15 border-pink-500/30 text-pink-200',
    accentTextClass: 'text-pink-400',
  },
];

export function getSpecialistProfile(id?: SpecialistId): SpecialistProfile {
  return SPECIALIST_PROFILES.find((s) => s.id === id) || SPECIALIST_PROFILES[0];
}
