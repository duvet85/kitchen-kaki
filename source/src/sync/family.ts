import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SupabaseClient, createClient } from '@supabase/supabase-js';

/**
 * Family sharing through the owner's own Supabase project (free tier).
 * One "household" row holds the whole app state as JSON; every phone in the
 * family signs in anonymously and joins with an invite code.
 */
export type Role = 'owner' | 'parent' | 'helper';
export interface FamilyConfig {
  url: string;
  /** Supabase publishable (anon) key: designed to be public, safe on phones */
  key: string;
  householdId: string;
  role: Role;
  myName: string;
  userId: string;
}
export interface Member { user_id: string; name: string; role: Role }

export class FamilyError extends Error {}

const CFG = 'kitchenkaki.family';

export const loadConfig = async (): Promise<FamilyConfig | null> => {
  const raw = await AsyncStorage.getItem(CFG).catch(() => null);
  return raw ? JSON.parse(raw) : null;
};
const saveConfig = (c: FamilyConfig) => AsyncStorage.setItem(CFG, JSON.stringify(c));

let cached: { url: string; key: string; sb: SupabaseClient } | null = null;
export function client(url: string, key: string): SupabaseClient {
  if (cached && cached.url === url && cached.key === key) return cached.sb;
  const sb = createClient(url, key, {
    auth: { storage: AsyncStorage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'kitchenkaki.auth' },
  });
  cached = { url, key, sb };
  return sb;
}

/** Each phone gets its own anonymous sign-in, kept on the phone. */
export async function signedIn(sb: SupabaseClient): Promise<string> {
  const { data } = await sb.auth.getSession();
  if (data.session) return data.session.user.id;
  const { data: d, error } = await sb.auth.signInAnonymously();
  if (error || !d.user) {
    if (/anonymous/i.test(error?.message ?? '')) throw new FamilyError('Turn on "Allow anonymous sign-ins" in Supabase (Authentication > Sign In / Providers).');
    if (/fetch|network/i.test(error?.message ?? '')) throw new FamilyError("Couldn't reach Supabase. Check the project URL and the internet connection.");
    throw new FamilyError(error?.message ?? 'Sign-in failed.');
  }
  return d.user.id;
}

const cleanUrl = (u: string) => {
  const dash = u.match(/supabase\.com\/dashboard\/project\/([a-z0-9]{20})/i);
  if (dash) return `https://${dash[1]}.supabase.co`;
  let url = u.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').replace(/\/(rest|auth)\/v1.*$/, '');
  if (/^[a-z0-9]{20}$/i.test(url)) url = `https://${url}.supabase.co`;
  if (!/^https?:\/\//.test(url)) url = `https://${url}`;
  return url;
};

function explain(e: { message?: string; code?: string } | null): FamilyError {
  const m = e?.message ?? '';
  if (/create_household|join_household|schema cache|does not exist/i.test(m)) return new FamilyError('The Kitchen Kaki tables are missing. Run schema.sql in the Supabase SQL Editor first.');
  if (/pass needed/i.test(m)) return new FamilyError('This Supabase project already has a family, and a new family needs a setup link from its owner. Ask them for one (Settings > "Invite a friend to start their own family"), or join the family with an invite.');
  if (/invalid pass/i.test(m)) return new FamilyError('That setup link has already been used or has expired. Ask the owner for a new one.');
  if (/too many passes/i.test(m)) return new FamilyError('There are already 10 unused setup links. Use or wait for those first.');
  if (/not allowed/i.test(m)) return new FamilyError('Only the family owner can do that.');
  if (/invalid code/i.test(m)) return new FamilyError("That invite code didn't work. Ask for a new one.");
  if (/Invalid API key|JWT|apikey/i.test(m)) return new FamilyError('Supabase rejected the key. Copy the publishable (anon) key again.');
  return new FamilyError(m || 'Something went wrong with Supabase.');
}

const cleanKey = (k: string) => k.trim().replace(/^["']|["']$/g, '').replace(/\s+/g, '');

/** Is this the secret (service_role) key? It must never go on a phone. */
const isSecretKey = (k: string) => {
  if (/^sb_secret_/.test(k)) return true;
  try { return JSON.parse(unb64(k.split('.')[1] ?? '')).role === 'service_role'; } catch { return false; }
};

/**
 * Checks the project URL and key before signing in, and says the real reason when it cannot connect.
 * Calls only the project's public auth settings endpoint with the publishable key. Nothing about the family is sent.
 */
export async function diagnose(url: string, key: string): Promise<void> {
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.(co|in)$/i.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1)/.test(url)) {
    throw new FamilyError(`"${url}" doesn't look like a Supabase project URL. It should look like https://abcdefghijklmnopqrst.supabase.co (Supabase > Project Settings > API Keys, "Project URL"). Don't paste the dashboard page, the database URL or the key here.`);
  }
  if (isSecretKey(key)) throw new FamilyError('That is the secret key (service_role). Never put it in an app. Use the "publishable" key (starts with sb_publishable_) or the legacy "anon" key instead.');
  if (key.length < 20 || /^https?:/.test(key)) throw new FamilyError('The key looks too short or is a link. Copy the whole publishable key (starts with sb_publishable_) or the legacy anon key (starts with eyJ).');
  let res: Response;
  try {
    res = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: key } });
  } catch {
    const host = url.replace(/^https?:\/\//, '');
    throw new FamilyError(`Couldn't reach ${host}. Either the project URL has a typo (check the 20 letters), the project is paused (free projects pause after a week idle: open it in the Supabase dashboard and press Restore), or this page is not allowed to call Supabase. If you are using the claude.ai preview, try the GitHub Pages site instead: https://duvet85.github.io/kitchen-kaki/`);
  }
  if (res.status === 404) throw new FamilyError('Supabase answered, but this is not a project URL. Check the address has the form https://<20 letters>.supabase.co with nothing after it.');
  if (res.status === 401 || res.status === 403) throw new FamilyError('Supabase rejected the key. Copy the publishable key (sb_publishable_…) or the anon key (eyJ…) again from the same project as this URL, with no spaces.');
  if (!res.ok) throw new FamilyError(`Supabase answered with an error (${res.status}). If the project was just created, wait a minute and try again.`);
  const settings = await res.json().catch(() => null) as { external?: Record<string, boolean>; disable_signup?: boolean } | null;
  if (settings?.external && settings.external.anonymous_users === false) {
    throw new FamilyError('Connected, but "Allow anonymous sign-ins" is off. Turn it on in Supabase under Authentication > Sign In / Providers, then try again.');
  }
}

/** The same checks createFamily runs first, without creating anything. */
export const checkConnection = (urlIn: string, keyIn: string) => diagnose(cleanUrl(urlIn), cleanKey(keyIn));

export async function createFamily(urlIn: string, keyIn: string, familyName: string, myName: string, state: unknown, pass?: string): Promise<FamilyConfig> {
  const url = cleanUrl(urlIn);
  const key = cleanKey(keyIn);
  await diagnose(url, key);
  const sb = client(url, key);
  const userId = await signedIn(sb);
  const { data, error } = await sb.rpc('create_household', { p_family: familyName, p_name: myName, p_state: state, ...(pass ? { p_pass: pass } : {}) });
  if (error) throw explain(error);
  const cfg: FamilyConfig = { url, key, householdId: data as string, role: 'owner', myName, userId };
  await saveConfig(cfg);
  return cfg;
}

export async function joinFamily(inviteText: string, myName: string): Promise<FamilyConfig> {
  const inv = decodeInvite(inviteText);
  if (!inv) throw new FamilyError("That doesn't look like a Kitchen Kaki invite. Paste the whole message.");
  await diagnose(inv.u, inv.k);
  const sb = client(inv.u, inv.k);
  const userId = await signedIn(sb);
  const { data, error } = await sb.rpc('join_household', { p_code: inv.c, p_name: myName });
  if (error) throw explain(error);
  const row = (data as { household_id: string; role: Role }[])[0];
  const cfg: FamilyConfig = { url: inv.u, key: inv.k, householdId: row.household_id, role: row.role, myName, userId };
  await saveConfig(cfg);
  return cfg;
}

export async function leaveFamily(cfg: FamilyConfig) {
  const sb = client(cfg.url, cfg.key);
  const { data } = await sb.auth.getSession();
  if (data.session) await sb.from('household_members').delete().eq('household_id', cfg.householdId).eq('user_id', data.session.user.id);
  await sb.auth.signOut().catch(() => {});
  await AsyncStorage.removeItem(CFG);
}

export async function familyInfo(cfg: FamilyConfig) {
  const sb = client(cfg.url, cfg.key);
  const [h, m, i] = await Promise.all([
    sb.from('households').select('name').eq('id', cfg.householdId).maybeSingle(),
    sb.from('household_members').select('user_id,name,role').eq('household_id', cfg.householdId).order('joined_at'),
    cfg.role === 'helper' ? Promise.resolve({ data: null }) : sb.from('household_invites').select('parent_code,helper_code').eq('household_id', cfg.householdId).maybeSingle(),
  ]);
  return {
    name: (h.data?.name as string) ?? 'Our family',
    members: (m.data ?? []) as Member[],
    codes: i.data as { parent_code: string; helper_code: string } | null,
  };
}

export async function removeMember(cfg: FamilyConfig, userId: string) {
  const { error } = await client(cfg.url, cfg.key).rpc('remove_member', { p_household: cfg.householdId, p_user: userId });
  if (error) throw explain(error);
}

export async function resetInvites(cfg: FamilyConfig) {
  const { error } = await client(cfg.url, cfg.key).rpc('reset_invites', { p_household: cfg.householdId });
  if (error) throw explain(error);
}

/* Invites carry the project URL, the publishable key and the code, so a new phone needs nothing else. */
const b64 = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s: string) => atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));

export const encodeInvite = (cfg: FamilyConfig, code: string) => `KK1.${b64(JSON.stringify({ u: cfg.url, k: cfg.key, c: code }))}`;

/** A setup link lets a friend start their own family in this same Supabase project: it carries the URL, the publishable key and a one-use pass. */
export const encodeSetup = (cfg: FamilyConfig, pass: string) => `KK2.${b64(JSON.stringify({ u: cfg.url, k: cfg.key, p: pass }))}`;

export function decodeSetup(text: string): { u: string; k: string; p: string } | null {
  const m = text.match(/KK2\.([A-Za-z0-9_-]+)/);
  if (!m) return null;
  try {
    const v = JSON.parse(unb64(m[1]));
    return typeof v?.u === 'string' && typeof v?.k === 'string' && typeof v?.p === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** Owner: a one-use pass for a friend's own family (good for 14 days). */
/** Whether this phone may invite friends to start their own family (only the app's admin: an owner of the first family). */
export async function canInviteFriends(cfg: FamilyConfig): Promise<boolean> {
  const { data, error } = await client(cfg.url, cfg.key).rpc('is_app_admin');
  if (error) return false;
  return data === true;
}

export async function makeFamilyPass(cfg: FamilyConfig): Promise<string> {
  const { data, error } = await client(cfg.url, cfg.key).rpc('make_family_pass');
  if (error) {
    if (/make_family_pass|schema cache/i.test(error.message ?? '')) throw new FamilyError('Run the new schema.sql in the Supabase SQL Editor first (it adds the setup links).');
    throw explain(error);
  }
  return data as string;
}

export function decodeInvite(text: string): { u: string; k: string; c: string } | null {
  const m = text.match(/KK1\.([A-Za-z0-9_-]+)/);
  if (!m) return null;
  try {
    const v = JSON.parse(unb64(m[1]));
    return typeof v?.u === 'string' && typeof v?.k === 'string' && typeof v?.c === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** JSON with sorted keys, so two copies of the same state compare equal whatever order Postgres stored them in. */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.keys(x).sort().reduce((o, k) => { o[k] = x[k]; return o; }, {} as Record<string, unknown>)
    : x));
}

/** Translation through the family's Edge Function; the Gemini key stays in Supabase. */
export const translateViaFamily = async (cfg: FamilyConfig, body: { name: string; steps: string[]; lang: string; ingredients?: string[] }) => {
  const out = await callGemini<{ name: string; steps: string[]; ingredients?: string[] }>(cfg, body);
  // an older function ignores "ingredients" and only returns name and steps
  if (body.ingredients?.length && out.ingredients?.length !== body.ingredients.length) {
    throw new FamilyError('The translate function in Supabase is an older version: it translated the steps but not the ingredients. Paste the new code into it and Deploy again.');
  }
  return out;
};

/** "Ask Kitchen Kaki": Gemini's reply and proposed edits for a message and the menu, through the same function. */
export const kakiViaFamily = (cfg: FamilyConfig, text: string, ctx: import('../ai/kaki').KakiContext) =>
  callGemini<import('../ai/kaki').KakiRaw>(cfg, { mode: 'kaki', text, ctx });

/** "Ask Kitchen Kaki": structured reading of a message, through the same function. */
export const understandViaFamily = (cfg: FamilyConfig, text: string) =>
  callGemini<import('../ai/gemini').UnderstandRaw>(cfg, { mode: 'understand', text });

/** Recipe draft through the same function. Only the dish text and the grocery list are sent. */
/** "Scan a recipe": a photo or PDF (base64) read by Gemini; only what it shows is written up, steps are never made up. */
export type RawReceipt = { shop?: string; date?: string; lines?: { text?: unknown; price?: unknown; item?: unknown }[] };
export const receiptViaFamily = (cfg: FamilyConfig, file: string, mime: string, items: string[]) =>
  callGemini<RawReceipt>(cfg, { mode: 'receipt', file, mime, items });
export const scanViaFamily = (cfg: FamilyConfig, file: string, mime: string, catalogue: string[]) =>
  callGemini<import('../ai/draft').RawDraft & { captionMode?: boolean }>(cfg, { mode: 'draft', file, mime, catalogue });
export const draftViaFamily = async (cfg: FamilyConfig, text: string, catalogue: string[], caption = false) => {
  const out = await callGemini<import('../ai/draft').RawDraft & { captionMode?: boolean }>(cfg, { mode: 'draft', text, catalogue, ...(caption ? { caption: true } : {}) });
  // an older function ignores "caption" and would write steps of its own, so refuse its answer
  if (caption && !out.captionMode) throw new FamilyError('The translate function in Supabase is an older version, and it would make up steps the caption does not have. Paste the new code into it and Deploy again.');
  return out;
};

/** Reads a recipe from a web link (the function fetches the page; no Gemini needed). Only the link is sent. */
export const importViaFamily = (cfg: FamilyConfig, url: string) =>
  callGemini<import('../ai/importMap').Imported>(cfg, { mode: 'import', url });

/** "Browse": a simple, script-free copy of a web page for the in-app window. Only the link is sent. */
export interface Browsed { url: string; title: string; hasRecipe: boolean; html: string }
export const findViaFamily = (cfg: FamilyConfig, q: string, sites: string[]) =>
  callGemini<{ results: import('../ai/importMap').Imported[]; sitesTried?: number }>(cfg, { mode: 'find', q, sites });
export const browseViaFamily = (cfg: FamilyConfig, url: string) =>
  callGemini<Browsed>(cfg, { mode: 'browse', url });

/** Web recipe search through the same function (Google Search grounding). Only the search text is sent. */
export const searchViaFamily = (cfg: FamilyConfig, query: string) =>
  callGemini<import('../ai/search').Grounded>(cfg, { mode: 'search', query });

/** "Test Gemini": which models the key in Supabase can call, and whether text and web search work. Sends only fixed test prompts. */
export const testViaFamily = (cfg: FamilyConfig) =>
  callGemini<import('../ai/modelPick').GeminiReport>(cfg, { mode: 'check' });

/** Cooking lesson picks and tips through the same function. Only dish text (already filtered on the phone) is sent. */
export const lessonViaFamily = (cfg: FamilyConfig, dishes: import('../ai/lessonPlan').LessonCandidate[], lang: string) =>
  callGemini<import('../ai/lessonPlan').RawLessonPlan>(cfg, { mode: 'lesson', dishes, lang });

async function callGemini<T>(cfg: FamilyConfig, body: object): Promise<T> {
  const sb = client(cfg.url, cfg.key);
  const { data, error } = await sb.functions.invoke('translate', { body });
  if (!error) return data;
  let code = '', detail = '';
  try { const j = await (error as { context?: Response }).context?.json(); code = j?.error ?? ''; detail = j?.detail ?? ''; } catch { /* not JSON */ }
  const status = (error as { context?: Response }).context?.status;
  const msg: Record<string, string> = {
    no_key: 'Add the Gemini key in Supabase: Edge Functions > Secrets > GEMINI_API_KEY.',
    gemini_key: 'Google rejected the Gemini key saved in Supabase.',
    search_unavailable: "Web search needs billing on your Google key. Google Search isn't included in the free Gemini plan (with billing on, a monthly allowance is free, then it costs). Drafting a recipe from its name works on the free plan.",
    quota: 'The free Gemini limit is used up on every model for now. Try again later.',
    bad_url: "That doesn't look like a public web page link. Paste the full address, starting with https://",
    site_blocked: "That website doesn't let apps read its pages. Open the page, copy the recipe text and paste it into \"Add a recipe\" instead.",
    page_not_found: "That page wasn't found. Check the link and try again.",
    page_unreachable: "Couldn't reach that website. Check the link, or try again in a moment.",
    not_html: "That link isn't a web page (it may be a PDF or a video). Paste the recipe text instead.",
    too_big: "That page is too big to read. Paste the recipe text instead.",
    page_slow: "That website took too long to answer. Try again in a moment, or paste the recipe text instead.",
    not_in_family: 'This phone is not in the family any more.',
    not_signed_in: 'Sign-in expired. Reopen the app and try again.',
  };
  if (msg[code]) throw new FamilyError(msg[code]);
  if (status === 404 || /FunctionsRelayError|not found/i.test(error.message)) throw new FamilyError('The "translate" function isn\'t set up in Supabase yet.');
  if (status === 401) throw new FamilyError('Supabase refused the call. Untick "Verify JWT" on the translate function.');
  if (code === 'import_failed') throw new FamilyError(`Couldn't read that page${detail ? ` (${detail})` : ''}. Paste the recipe text instead.`);
  if (code === 'gemini' && detail) throw new FamilyError(`No Gemini model answered (${detail}). Tap "Test Gemini" in Settings to see what the key can do.`);
  if ((body as { mode?: string }).mode === 'browse') throw new FamilyError(status === 400 || code === 'bad_request' || code === 'no_key' || !code
    ? 'The translate function in Supabase is an older version and cannot show websites in the app yet. Paste the new code into it and Deploy again, or open the site in a new tab.'
    : "Couldn't open that page here. Open it in a new tab instead.");
  if ((body as { mode?: string; file?: string }).mode === 'draft' && (body as { file?: string }).file && (status === 400 || code === 'bad_request')) throw new FamilyError('The translate function in Supabase is an older version and cannot read photos or PDFs yet. Paste the new code into it and Deploy again.');
  if ((body as { mode?: string }).mode === 'receipt') throw new FamilyError(status === 400 || code === 'bad_request'
    ? 'The translate function in Supabase is an older version and cannot read receipts yet.'
    : "Couldn't read the receipt just now. Try again, or tap a price to type it in.");
  if ((body as { mode?: string }).mode === 'find') throw new FamilyError(status === 400 || code === 'bad_request' || code === 'no_key' || !code
    ? 'The translate function in Supabase is an older version and cannot search recipe websites yet. Paste the new code into it and Deploy again.'
    : "Couldn't search the recipe websites just now. Try again.");
  if ((body as { mode?: string }).mode === 'import' && (status === 400 || code === 'bad_request' || code === 'no_key')) throw new FamilyError('The translate function in Supabase is an older version and cannot import links yet. Paste the new code into it and Deploy again.');
  if ((code === 'bad_request' || status === 400) && ['check', 'kaki'].includes((body as { mode?: string }).mode ?? '')) throw new FamilyError('The translate function in Supabase is an older version. Paste the new code into it and Deploy again.');
  if ((body as { mode?: string }).mode === 'import') throw new FamilyError(`Couldn't read that page${status ? ` (the function answered ${status}${code ? `: ${code}` : ''})` : ''}. If it keeps happening, the translate function in Supabase may be an older version: paste the new code into it and Deploy again. Or paste the recipe text instead.`);
  throw new FamilyError('Gemini call failed. Try again.');
}
