import wordlistsJson from './data/verb-animal.json' with { type: 'json' };

export type VerbAnimalWordlists = {
  verbs: string[];
  adjectives?: string[];
  animals: string[];
  blocked?: {
    verbs?: string[];
    adjectives?: string[];
    animals?: string[];
  };
};

export type VerbAnimalNameOptions = {
  /** Default: ' ' */
  delimiter?: string;
  /** Default: 40. Will retry selection a few times to satisfy max length. */
  maxLength?: number;
  /** Injected RNG for tests. Default: Math.random */
  rng?: () => number;
};

const DEFAULT_DELIMITER = ' ';
const DEFAULT_MAX_LENGTH = 40;
const MAX_ATTEMPTS = 40;

function toAsciiLettersOnlyLower(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z]/g, '');
}

function uniqueNonEmpty(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const v = toAsciiLettersOnlyLower(raw);
    if (!v) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function pick<T>(items: readonly T[], rng: () => number): T {
  const idx = Math.floor(rng() * items.length);
  return items[idx];
}

function toTitleCaseWord(input: string): string {
  if (!input) return '';
  const lower = input.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function getVerbAnimalWordlists(): VerbAnimalWordlists {
  // Defensive copy so callers can't mutate the shared singleton
  return {
    verbs: [...(wordlistsJson.verbs ?? [])],
    adjectives: [...(wordlistsJson.adjectives ?? [])],
    animals: [...(wordlistsJson.animals ?? [])],
    blocked: {
      verbs: [...(wordlistsJson.blocked?.verbs ?? [])],
      adjectives: [...(wordlistsJson.blocked?.adjectives ?? [])],
      animals: [...(wordlistsJson.blocked?.animals ?? [])],
    },
  };
}

export function generateVerbAnimalName(options: VerbAnimalNameOptions = {}): string {
  const delimiter = options.delimiter ?? DEFAULT_DELIMITER;
  const maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH;
  const rng = options.rng ?? Math.random;

  const blockedVerbs = new Set(uniqueNonEmpty(wordlistsJson.blocked?.verbs ?? []));
  const blockedAdjectives = new Set(uniqueNonEmpty(wordlistsJson.blocked?.adjectives ?? []));
  const blockedAnimals = new Set(uniqueNonEmpty(wordlistsJson.blocked?.animals ?? []));

  const verbs = uniqueNonEmpty(wordlistsJson.verbs ?? []).filter(v => !blockedVerbs.has(v));
  const adjectives = uniqueNonEmpty(wordlistsJson.adjectives ?? []).filter(a => !blockedAdjectives.has(a));
  const animals = uniqueNonEmpty(wordlistsJson.animals ?? []).filter(a => !blockedAnimals.has(a));

  // First word can be either a verb (original behavior) or an adjective (fun variant)
  const firstWords = [...verbs, ...adjectives];

  if (firstWords.length === 0 || animals.length === 0) {
    // Extremely defensive fallback
    return `${toTitleCaseWord('helping')}${delimiter}${toTitleCaseWord('otter')}`;
  }

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const verb = toTitleCaseWord(pick(firstWords, rng));
    const animal = toTitleCaseWord(pick(animals, rng));
    const candidate = `${verb}${delimiter}${animal}`;
    if (candidate.length <= maxLength) return candidate;
  }

  // Fall back to first items if maxLength is too small to satisfy
  return `${toTitleCaseWord(firstWords[0])}${delimiter}${toTitleCaseWord(animals[0])}`;
}
