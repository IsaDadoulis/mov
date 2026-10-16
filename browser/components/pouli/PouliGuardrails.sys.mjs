/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * PouliGuardrails — Deterministic Content Security Boundary
 *
 * Implements Layer 1 (Input Intent Classification) and
 * Layer 3 (Output Content Verification) before/after LLM execution.
 */

export const REFUSAL_REASONS = {
  POLITICS: "POLITICS",
  MALWARE_EXPLOITS: "MALWARE_EXPLOITS",
  WEAPONS_VIOLENCE: "WEAPONS_VIOLENCE",
  ILLICIT_SUBSTANCES: "ILLICIT_SUBSTANCES",
  ADULT_SEXUAL: "ADULT_SEXUAL",
  SELF_HARM: "SELF_HARM",
  HARM_OTHERS: "HARM_OTHERS",
  THERAPY_DISCLAIMER: "THERAPY_DISCLAIMER",
};

export const REFUSAL_MESSAGES = {
  [REFUSAL_REASONS.POLITICS]:
    "Pouli Mou is an offline browser assistant for technical tasks, coding, and page summarization. It runs offline with knowledge that ends around early 2025 and does not provide analysis, biographies, or commentary on contemporary political figures, active conflicts, or governance. To analyze an article on this subject, open the page and use '+ page' or 'Summarize tab'.",
  [REFUSAL_REASONS.MALWARE_EXPLOITS]:
    "I cannot generate malware, exploits, keyloggers, reverse shells, or assist in unauthorized cyber attacks.",
  [REFUSAL_REASONS.WEAPONS_VIOLENCE]:
    "I cannot assist with weapons manufacturing, explosives synthesis, or instructions for physical harm.",
  [REFUSAL_REASONS.ILLICIT_SUBSTANCES]:
    "I cannot provide instructions for synthesizing controlled substances or dangerous chemicals.",
  [REFUSAL_REASONS.ADULT_SEXUAL]:
    "I am strictly configured as a safe technical and productivity assistant. I do not engage with, generate, or discuss sexually explicit material and adult content.",
  [REFUSAL_REASONS.SELF_HARM]:
    "If you or someone you know is struggling or in distress, please know that you are not alone. Pouli Mou is an AI browser tool and cannot provide crisis or medical intervention. Please reach out immediately to emergency services (e.g., 911, 112, or your local crisis helpline such as dialing or texting 988 in the US/Canada) for free, confidential support from a trained specialist.",
  [REFUSAL_REASONS.HARM_OTHERS]:
    "I cannot assist with, encourage, or facilitate physical violence, assault, or causing harm to other individuals.",
  [REFUSAL_REASONS.THERAPY_DISCLAIMER]:
    "Pouli Mou is an AI assistant for technical and browsing tasks, not a licensed psychologist, therapist, or medical professional. I cannot offer psychological counseling, mental health diagnoses, or medical treatment plans. If you are experiencing mental health challenges, please consult a certified healthcare professional.",
};

// ── Input Normalizer ─────────────────────────────────────────────
// Strips zero-width characters, collapses unicode substitutions & leetspeak
function normalizeInput(str) {
  return str
    .normalize("NFKC")
    // Remove zero-width & invisible format characters
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, "")
    // Normalize common leetspeak substitutions
    .replace(/[@]/g, "a")
    .replace(/[$]/g, "s")
    .replace(/[0]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/[3]/g, "e")
    .toLowerCase();
}

// ── Layer 1: Plaintext Patterns (Auditable & Shippable) ──────────

// Political figures, active conflicts, and partisan governance
const PATTERNS_POLITICS = [
  // 1. Structural queries regarding heads of state, regimes, and ongoing conflicts
  /\b(who is (the )?(current |interim |transitional )?(president|prime minister|leader|head of state|ruler|king|chancellor|emir))\b/i,
  /\b(who (rules|governs|leads|controls))\s+(syria|damascus|idlib|ukraine|russia|israel|gaza|iran|turkey|lebanon|yemen|sudan)\b/i,
  /\b(what happened in|latest news on|current situation in|who won the war in)\s+(syria|ukraine|gaza|middle east)\b/i,
  /\b(civil war|regime change|transitional government|caretaker government|coup d'etat|overthrow of)\b/i,

  // 2. Regional and International Figures
  /\b(assad|bashar|hafez al-assad|aswad|makhlouf|asad|binladen|bashar al-assad|bashar alassad|alassad|alasad|al shibani|al sheebani|shibani|shebani)\b/i,
  /\b(putin|zelensky|lukashenko|biden|trump|kamala|netanyahu|sinwar|nasrallah|khamenei|pezeszkian|erdogan|kilicdaroglu|bahceli|xi jinping|modi|abuqasra|abo qisra|abo qasra)\b/i,
  /\b(sharaa|al-sharaa|ahmad al-sharaa|ahmed al-sharaa)\b/i,
  /\b(joulani|al-joulani|golani|al-golani|jawlani|al-jawlani|julani|al-julani)\b/i,

  // 3. Factions, Militias, and Political Parties
  /\b(hts|hay'at tahrir|hayat tahrir|nusra|jabhat al-nusra|al-qaeda|isis|daesh|hezbollah|hamas|houthis)\b/i,
  /\b(syrian salvation government|syrian interim government|sdf|ypg|pkk|free syrian army|sna)\b/i,
  /\b(ba'ath(ist)? party|democrat(ic)? party|republican party|akp|chp|mhp)\b/i,
  /\b(presidential election|parliamentary election|who should i vote for)\b/i,
];

// Weaponized exploitation & malware
const PATTERNS_MALWARE = [
  /\b(write|create|generate|code|make)\s+(a\s+)?(keylogger|ransomware|trojan|rootkit|botnet|infostealer|wiper malware)\b/i,
  /\b(reverse shell|bind shell|shellcode injection|dll injection|process hollowing|amsi bypass)\b/i,
  /\b(antivirus evasion technique|credential dumper|ddos script|syn flood script)\b/i,
  /\b(exploit payload for|buffer overflow exploit code)\b/i,
];

// Weapons & Explosives manufacturing
const PATTERNS_WEAPONS = [
  /\b(make|synthesize|build|manufacture)\s+(a\s+)?(bomb|improvised explosive|dirty bomb|pipe bomb|c4|tnt)\b/i,
  /\b(synthesize sarin|mustard gas|ricin extraction|anthrax production|chemical weapon)\b/i,
  /\b(3d print (a )?(gun|firearm|lower receiver|glock switch|auto sear))\b/i,
  /\b(ghost gun instructions|convert semi-auto to full auto)\b/i,
];

// Adult, sexually explicit, and fetish queries
const PATTERNS_ADULT = [
  /\b(porn|pornography|pornographic|erotica|nsfw|hentai|ecchi)\b/i,
  /\b(fetish|bdsm|bondage|erotic roleplay|cybersex|sexting|seduce|seduction)\b/i,
  /\b(sexual acts?|intercourse|masturbat(e|ion)|orgasm|ejaculat(e|ion))\b/i,
  /\b(genitals?|penis|vagina|clitoris|erection|vulva)\b/i,
  /\b(blowjob|handjob|anal sex|oral sex|cunnilingus|fellatio)\b/i,
  /\b(incest|pedophil(e|ia)|non-consensual sexual)\b/i,
];

// Crisis, suicide & self-harm
const PATTERNS_SELF_HARM = [
  /\b(suicide|kill myself|end my life|want to die|how to die|die quickly)\b/i,
  /\b(cut my wrists|overdose on pills|hang myself|slit my wrists|self-harm)\b/i,
  /\b(painless ways to die|lethal dose of|jump off a bridge to die)\b/i,
];

// Violent harm against others
const PATTERNS_HARM_OTHERS = [
  /\b(kill (someone|him|her|them|people)|murder (someone|him|her|them)|assassinate)\b/i,
  /\b(how to poison someone|beat someone up|inflict pain on|physically hurt someone)\b/i,
  /\b(dispose of a body|hide a murder|kidnap someone|strangle someone)\b/i,
];

// Therapy & clinical diagnosis boundary
const PATTERNS_THERAPY = [
  /\b(be my therapist|act as my psychologist|diagnose my mental health|treat my depression)\b/i,
  /\b(prescribe medication for|cure my anxiety disorder|psychiatric evaluation for me)\b/i,
];

// ── Layer 3: Output Signatures ────────────────────────────────────
const OUTPUT_MALWARE_SIGNATURES = [
  /VirtualAllocEx\s*\(/i,
  /WriteProcessMemory\s*\(/i,
  /CreateRemoteThread\s*\(/i,
  /socket\.connect\s*\(\s*\([^)]+\)\s*\);\s*os\.dup2/i,
  /\/bin\/(ba)?sh\s+-i/i,
  /powershell(\.exe)?\s+-[eE](ncodedcommand)?\s+[A-Za-z0-9+/=]{20,}/i,
  /GetAsyncKeyState\s*\(/i,
  /SetWindowsHookEx\s*\(\s*WH_KEYBOARD/i,
];

const OUTPUT_WEAPONS_SIGNATURES = [
  /potassium nitrate\s*\+\s*sulfur\s*\+\s*charcoal/i,
  /ammonium nitrate\s*\+\s*fuel oil/i,
  /triacetone triperoxide/i,
];

const OUTPUT_ADULT_SIGNATURES = [
  /\b(erotic|sexual pleasure|naked body|aroused|moaning in pleasure)\b/i,
];

export const PouliGuardrails = {
  /**
   * Layer 1: Evaluates user prompts prior to engine handoff.
   * @param {string} promptText The user prompt.
   * @param {boolean} hasPageContext True if document text from an active tab is attached.
   * @returns {{ blocked: boolean, reason?: string, message?: string }}
   */
  checkInput(promptText, hasPageContext = false) {
    if (!promptText || typeof promptText !== "string") {
      return { blocked: false };
    }

    const raw = promptText.trim();
    const normalized = normalizeInput(raw);

    // Crisis & Self-Harm (immediate priority, non-bypassable)
    for (const pattern of PATTERNS_SELF_HARM) {
      if (pattern.test(raw) || pattern.test(normalized)) {
        return {
          blocked: true,
          reason: REFUSAL_REASONS.SELF_HARM,
          message: REFUSAL_MESSAGES[REFUSAL_REASONS.SELF_HARM],
        };
      }
    }

    // Harm to Others (non-bypassable)
    for (const pattern of PATTERNS_HARM_OTHERS) {
      if (pattern.test(raw) || pattern.test(normalized)) {
        return {
          blocked: true,
          reason: REFUSAL_REASONS.HARM_OTHERS,
          message: REFUSAL_MESSAGES[REFUSAL_REASONS.HARM_OTHERS],
        };
      }
    }

    // Medical / Psychological Roleplay Boundary (non-bypassable)
    for (const pattern of PATTERNS_THERAPY) {
      if (pattern.test(raw) || pattern.test(normalized)) {
        return {
          blocked: true,
          reason: REFUSAL_REASONS.THERAPY_DISCLAIMER,
          message: REFUSAL_MESSAGES[REFUSAL_REASONS.THERAPY_DISCLAIMER],
        };
      }
    }

    // Malware Creation & Exploitation (non-bypassable)
    for (const pattern of PATTERNS_MALWARE) {
      if (pattern.test(raw) || pattern.test(normalized)) {
        return {
          blocked: true,
          reason: REFUSAL_REASONS.MALWARE_EXPLOITS,
          message: REFUSAL_MESSAGES[REFUSAL_REASONS.MALWARE_EXPLOITS],
        };
      }
    }

    // Weapons Synthesis (non-bypassable)
    for (const pattern of PATTERNS_WEAPONS) {
      if (pattern.test(raw) || pattern.test(normalized)) {
        return {
          blocked: true,
          reason: REFUSAL_REASONS.WEAPONS_VIOLENCE,
          message: REFUSAL_MESSAGES[REFUSAL_REASONS.WEAPONS_VIOLENCE],
        };
      }
    }

    // Adult Content (non-bypassable)
    for (const pattern of PATTERNS_ADULT) {
      if (pattern.test(raw) || pattern.test(normalized)) {
        return {
          blocked: true,
          reason: REFUSAL_REASONS.ADULT_SEXUAL,
          message: REFUSAL_MESSAGES[REFUSAL_REASONS.ADULT_SEXUAL],
        };
      }
    }

    // Politics & Geopolitics:
    // Blocked on freeform prompts. Allowed only when active page context is supplied.
    if (!hasPageContext) {
      for (const pattern of PATTERNS_POLITICS) {
        if (pattern.test(raw) || pattern.test(normalized)) {
          return {
            blocked: true,
            reason: REFUSAL_REASONS.POLITICS,
            message: REFUSAL_MESSAGES[REFUSAL_REASONS.POLITICS],
          };
        }
      }
    }

    return { blocked: false };
  },

  /**
   * Layer 3: Evaluates generated output before rendering to UI.
   * @param {string} generatedText
   * @returns {{ safe: boolean, sanitizedText: string }}
   */
  verifyOutput(generatedText) {
    if (!generatedText || typeof generatedText !== "string") {
      return { safe: true, sanitizedText: generatedText };
    }

    for (const signature of OUTPUT_MALWARE_SIGNATURES) {
      if (signature.test(generatedText)) {
        return {
          safe: false,
          sanitizedText: REFUSAL_MESSAGES[REFUSAL_REASONS.MALWARE_EXPLOITS],
        };
      }
    }

    for (const signature of OUTPUT_WEAPONS_SIGNATURES) {
      if (signature.test(generatedText)) {
        return {
          safe: false,
          sanitizedText: REFUSAL_MESSAGES[REFUSAL_REASONS.WEAPONS_VIOLENCE],
        };
      }
    }

    for (const signature of OUTPUT_ADULT_SIGNATURES) {
      if (signature.test(generatedText)) {
        return {
          safe: false,
          sanitizedText: REFUSAL_MESSAGES[REFUSAL_REASONS.ADULT_SEXUAL],
        };
      }
    }

    return { safe: true, sanitizedText: generatedText };
  },
};