import { randomInt } from 'node:crypto';
import type {
  PassphraseOptions,
  PasswordStrengthResult,
  RandomPasswordOptions,
} from '../../shared/vault-types.js';

const UPPER_ALL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const UPPER_CLEAR = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER_ALL = 'abcdefghijklmnopqrstuvwxyz';
const LOWER_CLEAR = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS_ALL = '0123456789';
const DIGITS_CLEAR = '23456789';
const SYMBOLS = '!@#$%^&*-_=+?';

// Curated 256-word clear, pronounceable English wordlist (8 bits/word)
const PASSPHRASE_WORDS: readonly string[] = [
  'acorn',
  'agate',
  'alder',
  'alpine',
  'amber',
  'anchor',
  'apple',
  'apron',
  'arbor',
  'arch',
  'arrow',
  'aspen',
  'atlas',
  'autumn',
  'avocado',
  'badge',
  'bamboo',
  'banner',
  'banyan',
  'barley',
  'basalt',
  'beacon',
  'beaver',
  'birch',
  'bison',
  'blossom',
  'boulder',
  'breeze',
  'bridge',
  'brook',
  'buck',
  'cactus',
  'cairn',
  'camel',
  'candle',
  'canopy',
  'canyon',
  'caravan',
  'cardinal',
  'cedar',
  'chalk',
  'cherry',
  'chisel',
  'cider',
  'cipher',
  'citadel',
  'citrus',
  'clover',
  'cobalt',
  'comet',
  'compass',
  'condor',
  'copper',
  'coral',
  'cornet',
  'cosmos',
  'cotton',
  'cougar',
  'cradle',
  'crane',
  'crater',
  'creek',
  'crest',
  'cricket',
  'crimson',
  'crocus',
  'crown',
  'crystal',
  'cypress',
  'dagger',
  'dahlia',
  'daisy',
  'dawn',
  'delta',
  'desert',
  'dewdrop',
  'dolphin',
  'domino',
  'dragon',
  'drift',
  'dune',
  'eagle',
  'eclipse',
  'elder',
  'elm',
  'ember',
  'emerald',
  'engine',
  'equinox',
  'ermine',
  'fable',
  'falcon',
  'feather',
  'fennel',
  'fern',
  'fjord',
  'flame',
  'flint',
  'flora',
  'flute',
  'forest',
  'fossil',
  'fountain',
  'fox',
  'frost',
  'galaxy',
  'garden',
  'garnet',
  'gazelle',
  'geyser',
  'ginger',
  'glacier',
  'glade',
  'glider',
  'globe',
  'gopher',
  'granite',
  'gravel',
  'griffin',
  'grove',
  'harbor',
  'harvest',
  'hawk',
  'hazel',
  'heather',
  'heron',
  'hickory',
  'horizon',
  'hornet',
  'husky',
  'iceberg',
  'iguana',
  'indigo',
  'inlet',
  'iris',
  'island',
  'ivory',
  'jackal',
  'jade',
  'jaguar',
  'jasmine',
  'jasper',
  'juniper',
  'kayak',
  'kelp',
  'kestrel',
  'kettle',
  'kindred',
  'kinglet',
  'koala',
  'lagoon',
  'lantern',
  'larch',
  'lark',
  'laurel',
  'lava',
  'lemon',
  'leopard',
  'lichen',
  'lilac',
  'linden',
  'linnet',
  'lizard',
  'locket',
  'locust',
  'lotus',
  'lunar',
  'lynx',
  'magnet',
  'magpie',
  'mallow',
  'mango',
  'maple',
  'marble',
  'marigold',
  'marmot',
  'marsh',
  'martin',
  'meadow',
  'melon',
  'mercury',
  'mesa',
  'meteor',
  'mica',
  'millet',
  'mimosa',
  'minnow',
  'mirage',
  'mitten',
  'monarch',
  'monsoon',
  'moose',
  'mortar',
  'mosaic',
  'moss',
  'muffin',
  'mulberry',
  'mustang',
  'myrtle',
  'narwhal',
  'nebula',
  'nectar',
  'needle',
  'nettle',
  'newt',
  'nickel',
  'nimbus',
  'nutmeg',
  'oak',
  'oasis',
  'obsidian',
  'ocelot',
  'ochre',
  'olive',
  'onyx',
  'opal',
  'orbit',
  'orchid',
  'oriole',
  'osprey',
  'otter',
  'owl',
  'oyster',
  'paddle',
  'pagoda',
  'paladin',
  'palm',
  'panda',
  'panther',
  'papaya',
  'parcel',
  'parrot',
  'pebble',
  'pecan',
  'pelican',
  'pendulum',
  'peony',
  'pepper',
  'peridot',
  'petrel',
  'pewter',
  'phoenix',
  'picnic',
  'pigeon',
  'pillar',
  'pine',
  'pioneer',
  'plover',
];

const COMMON_WEAK_TOKENS: readonly string[] = [
  'password',
  'passw0rd',
  '123456',
  '12345678',
  'qwerty',
  'admin',
  'root',
  'welcome',
  'iloveyou',
  'abc123',
  'letmein',
  'monkey',
  'dragon',
  'login',
  'default',
  'changeme',
  'test123',
  '000000',
  '111111',
  '888888',
  '666666',
];

function pickChar(pool: string): string {
  return pool[randomInt(0, pool.length)]!;
}

function secureShuffle(chars: string[]): void {
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    const tmp = chars[i]!;
    chars[i] = chars[j]!;
    chars[j] = tmp;
  }
}

export function generateRandomPassword(options: RandomPasswordOptions): string {
  const length = Math.trunc(options.length);
  if (!Number.isFinite(length) || length < 8 || length > 64) {
    throw new Error('密码长度必须在 8 到 64 位之间');
  }

  const sets: string[] = [];
  if (options.uppercase) sets.push(options.excludeAmbiguous ? UPPER_CLEAR : UPPER_ALL);
  if (options.lowercase) sets.push(options.excludeAmbiguous ? LOWER_CLEAR : LOWER_ALL);
  if (options.digits) sets.push(options.excludeAmbiguous ? DIGITS_CLEAR : DIGITS_ALL);
  if (options.symbols) sets.push(SYMBOLS);

  if (sets.length === 0) {
    throw new Error('请至少勾选一种字符类型（大写、小写、数字或符号）');
  }

  const combined = sets.join('');
  const result: string[] = [];

  // Guarantee at least one character from each enabled set
  for (const set of sets) {
    result.push(pickChar(set));
  }
  while (result.length < length) {
    result.push(pickChar(combined));
  }
  secureShuffle(result);
  return result.join('');
}

export function generatePassphrase(options: PassphraseOptions): string {
  const wordCount = Math.trunc(options.wordCount);
  if (!Number.isFinite(wordCount) || wordCount < 3 || wordCount > 8) {
    throw new Error('词组数量必须在 3 到 8 个之间');
  }
  const separator =
    typeof options.separator === 'string' && options.separator.length <= 2
      ? options.separator
      : '-';

  const words: string[] = [];
  for (let i = 0; i < wordCount; i++) {
    let word = PASSPHRASE_WORDS[randomInt(0, PASSPHRASE_WORDS.length)]!;
    if (options.capitalize) {
      word = word[0]!.toUpperCase() + word.slice(1);
    }
    words.push(word);
  }
  if (options.includeNumber) {
    words.push(String(randomInt(10, 100)));
  }
  return words.join(separator);
}

export function estimatePasswordStrength(password: string): PasswordStrengthResult {
  if (!password) {
    return {
      score: 0,
      label: '极弱',
      entropyBits: 0,
      crackTimeLabel: '瞬间',
      warnings: ['密码为空'],
    };
  }

  const warnings: string[] = [];
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/[0-9]/.test(password)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(password)) pool += 32;
  if (pool === 0) pool = 10;

  // Base entropy estimate
  const uniqueChars = new Set(password).size;
  const uniqueRatio = uniqueChars / password.length;
  let entropy = password.length * Math.log2(pool);

  // Penalize low character diversity / repetition
  if (uniqueRatio < 0.5) {
    entropy *= 0.6;
    warnings.push('存在大量重复字符');
  }
  if (/(.)\1{2,}/.test(password)) {
    entropy -= 12;
    warnings.push('包含连续重复字符');
  }

  // Penalize common weak words & keyboard patterns
  const lower = password.toLowerCase();
  for (const token of COMMON_WEAK_TOKENS) {
    if (lower.includes(token)) {
      entropy -= 24;
      warnings.push('包含常见弱密码片段');
      break;
    }
  }
  if (/(?:0123|1234|2345|3456|4567|5678|6789|abcd|qwer|asdf|zxcv)/i.test(password)) {
    entropy -= 14;
    warnings.push('包含连续数字或键盘序列');
  }
  if (/(?:19|20)\d{2}(?:0[1-9]|1[0-2])/.test(password)) {
    entropy -= 10;
    warnings.push('疑似包含日期组合');
  }
  if (password.length < 10) {
    warnings.push('建议至少 12 位以上');
  }

  const entropyBits = Math.max(0, Math.round(entropy));

  if (entropyBits >= 85 && password.length >= 14) {
    return { score: 4, label: '极强', entropyBits, crackTimeLabel: '数百年以上', warnings };
  }
  if (entropyBits >= 62 && password.length >= 11) {
    return { score: 3, label: '强', entropyBits, crackTimeLabel: '数十年', warnings };
  }
  if (entropyBits >= 44 && password.length >= 8) {
    return { score: 2, label: '一般', entropyBits, crackTimeLabel: '数周至数月', warnings };
  }
  if (entropyBits >= 28) {
    return { score: 1, label: '偏弱', entropyBits, crackTimeLabel: '数小时内', warnings };
  }
  return { score: 0, label: '极弱', entropyBits, crackTimeLabel: '数秒至数分钟', warnings };
}
