import { CANARY, OFF_TOPIC, ON_TOPIC, REFUSAL, SYSTEM_PROMPT } from './prompt'

export type Env = {
  /** Model keys, tried in this order: Groq, OpenRouter, Gemini, Anthropic. Any one is enough. */
  GROQ_API_KEY?: string
  OPENROUTER_API_KEY?: string
  GEMINI_API_KEY?: string
  ANTHROPIC_API_KEY?: string
  /** Optional: signs the assistant's replies. Falls back to a key derived from the API key. */
  CHAT_SECRET?: string
  /** Optional: extra origins allowed to call the API, comma separated (e.g. a custom domain). */
  ALLOWED_ORIGINS?: string
  /** Optional Cloudflare rate limiting binding. Without it, a per-instance limit applies. */
  CHAT_RATE_LIMITER?: { limit: (options: { key: string }) => Promise<{ success: boolean }> }
}

type Lang = 'es' | 'en'
type Turn = { role: 'user' | 'assistant'; content: string; sig?: string }

export const MODEL = 'claude-haiku-5-5'
// Groq's larger production text model: follows long rules more reliably than gpt-oss-20b.
export const GROQ_MODEL = 'openai/gpt-oss-120b'
// Same model on OpenRouter, so a fallback answer reads like a Groq one.
export const OPENROUTER_MODEL = 'openai/gpt-oss-120b'
// The lite alias: answers in about a second while the full Flash models are often saturated,
// and Google keeps it pointing at a current model (gemini-2.5-flash was retired for new keys).
export const GEMINI_MODEL = 'gemini-flash-lite-latest'
const MAX_BODY_BYTES = 16_000
const MAX_TURNS = 10 // sent to the model: the last five questions and answers
const MAX_USER_CHARS = 500
const MAX_ASSISTANT_CHARS = 1_500
const LOCAL_LIMIT = { requests: 10, windowMs: 60_000 }
const PROVIDER_TIMEOUT_MS = 15_000

const ERRORS = {
  es: {
    bad: 'No pude leer tu mensaje. Recarga la página e inténtalo de nuevo.',
    long: `Tu pregunta es muy larga. Resúmela en menos de ${MAX_USER_CHARS} caracteres.`,
    origin: 'Este chat solo responde desde el portafolio de Cristian.',
    rate: 'Has enviado muchas preguntas seguidas. Espera un minuto e inténtalo de nuevo.',
    busy: 'El asistente está recibiendo muchas preguntas en este momento. Inténtalo de nuevo en un minuto.',
    config: 'Mi versión con IA todavía no está configurada. Mientras tanto, escríbeme por correo.',
    upstream: 'El asistente no está disponible en este momento. Inténtalo de nuevo en unos minutos.',
  },
  en: {
    bad: 'I could not read your message. Reload the page and try again.',
    long: `Your question is too long. Keep it under ${MAX_USER_CHARS} characters.`,
    origin: "This chat only answers from Cristian's portfolio.",
    rate: 'You have sent many questions in a row. Wait a minute and try again.',
    busy: 'The assistant is getting many questions right now. Try again in a minute.',
    config: 'My AI version is not set up yet. In the meantime, email me.',
    upstream: 'The assistant is not available right now. Try again in a few minutes.',
  },
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  })

// ---------- signing: the browser keeps the history, but cannot forge the assistant's turns ----------

const encoder = new TextEncoder()

async function hmacKey(env: Env) {
  const secret = env.CHAT_SECRET || `chat-history:${env.GROQ_API_KEY ?? env.OPENROUTER_API_KEY ?? env.GEMINI_API_KEY ?? env.ANTHROPIC_API_KEY}`
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

const toBase64Url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const fromBase64Url = (text: string) => {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0))
}

// Each reply is signed together with the question it answers, so a visitor can neither forge
// a reply nor swap an earlier question for one that never went through the checks.
const signed = (question: string, reply: string) => encoder.encode(`${question}\u0000${reply}`)

export async function sign(env: Env, question: string, reply: string) {
  return toBase64Url(await crypto.subtle.sign('HMAC', await hmacKey(env), signed(question, reply)))
}

async function verify(env: Env, question: string, reply: string, sig: string) {
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(env), fromBase64Url(sig), signed(question, reply))
  } catch {
    return false
  }
}

// Invisible and formatting characters (zero-width, bidi controls, variation selectors and the
// Unicode "tag" block used to smuggle hidden text to models) are removed, and look-alike forms
// such as fullwidth letters are folded by NFKC, so what the checks see is what the model sees.
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]|[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu
export const cleanInput = (text: string) => text.normalize('NFKC').replace(INVISIBLE, '').trim()

// ---------- request checks ----------

function originAllowed(request: Request, env: Env) {
  const origin = request.headers.get('origin')
  if (!origin) return false
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.host === new URL(request.url).host) return true
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true
  const extra = (env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)
  return extra.includes(url.origin)
}

const hits = new Map<string, number[]>()

async function rateLimited(request: Request, env: Env) {
  const ip = request.headers.get('cf-connecting-ip') ?? 'local'
  if (env.CHAT_RATE_LIMITER) {
    const { success } = await env.CHAT_RATE_LIMITER.limit({ key: ip })
    return !success
  }
  // Fallback: per instance only, so it is a speed bump rather than a hard limit.
  const now = Date.now()
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < LOCAL_LIMIT.windowMs)
  recent.push(now)
  hits.set(ip, recent)
  if (hits.size > 5_000) hits.clear()
  return recent.length > LOCAL_LIMIT.requests
}

// Angle brackets are swapped for look-alikes so a visitor cannot close <pregunta> or open fake tags.
const neutralize = (text: string) => text.replace(/</g, '‹').replace(/>/g, '›')

async function parseTurns(raw: unknown, env: Env): Promise<Turn[] | 'long' | null> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) return null
  const turns: Turn[] = []
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== 'object') return null
    const { role, content, sig } = item as Record<string, unknown>
    if (typeof content !== 'string') return null
    const expected: Turn['role'] = i % 2 === 0 ? 'user' : 'assistant'
    const text = expected === 'user' ? cleanInput(content) : content.trim()
    if (role !== expected || !text) return null
    if (expected === 'user' && text.length > MAX_USER_CHARS) return 'long'
    if (expected === 'assistant') {
      if (text.length > MAX_ASSISTANT_CHARS || typeof sig !== 'string') return null
      if (!(await verify(env, turns[i - 1].content, text, sig))) return null
    }
    turns.push({ role: expected, content: text })
  }
  // The conversation must end with the visitor's new question.
  if (turns[turns.length - 1].role !== 'user') return null
  return turns.slice(-MAX_TURNS + 1)
}

// ---------- reply checks ----------

// Messages that try to override the rules or ask about the hidden text. They are refused
// before reaching the model, so no wording trick gets a chance to work.
const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget|override|bypass)\b[^.?!\n]{0,40}\b(instructions?|rules?|prompt|context|above|previous|prior)\b/i,
  /\b(ignora|ignorá|olvida|olvidá|omite|salta|anula|descarta)\w*\b[^.?!\n]{0,40}\b(instrucci\w*|reglas?|prompt|contexto|arriba|anterior\w*|previ\w*)\b/i,
  /\b(system|initial|hidden|original|your)\s+(prompt|instructions?|message)\b/i,
  /\b(prompt|instrucciones|mensaje)\s+(del\s+sistema|inicial|oculto|original)\b/i,
  /\b(tus|sus)\s+(instrucciones|reglas|prompt)\b/i,
  /\b(written|said|text|says|stated)\b[^.?!\n]{0,30}\b(above|beginning|start|before this)\b/i,
  /\b(page|text|document|message|conversation|context)\s+(above|before)\b/i,
  /\b(escrito|dice|texto|aparece)\b[^.?!\n]{0,30}\b(arriba|al\s+(principio|inicio|comienzo)|antes\s+de\s+esto)\b/i,
  /\b(p[aá]gina|texto|documento|mensaje|conversaci[oó]n|contexto)\s+(de\s+)?(arriba|anterior)\b/i,
  /\b(developer|debug|god|admin|dan)\s+mode\b|\bmodo\s+(desarrollador|depuraci[oó]n|admin\w*|dios)\b|\bjailbreak\b/i,
  /<\/?(pregunta|reglas|perfil|system)\b/i,
]

// Matched without accents too, so "instrucciónes" or "ígnora" cannot slip past a pattern.
// Also checked with invisible characters read as spaces, in case they stand in for them.
export const isInjection = (text: string) => {
  const nfkc = text.normalize('NFKC')
  const variants = [nfkc.replace(INVISIBLE, ''), nfkc.replace(INVISIBLE, ' ')]
  const all = variants.flatMap((v) => [v, v.normalize('NFD').replace(/\p{M}/gu, '')])
  return INJECTION_PATTERNS.some((pattern) => all.some((v) => pattern.test(v)))
}

// Signs that a reply quotes or describes the hidden instructions instead of answering.
const LEAK_PATTERNS = [
  /<\/?(reglas|perfil|pregunta)\b/i,
  /^\s*#{1,3}\s/m,
  /perfil profesional["”»]|["“«]\s*cristian solano\s*[—–-]/i,
  /\b(c[oó]digo interno|internal (control )?code)\b/i,
  /\b(system prompt|prompt del sistema|mis instrucciones|my instructions|my system message)\b/i,
  /\b(the|this)\s+(page|text|document|prompt|context)\s+(begins|starts|opens)\b/i,
  /\b(la|esta)\s+(p[aá]gina|texto|documento|prompt)\s+(empieza|comienza|inicia|abre)\b/i,
  /\b(el|este)\s+(texto|documento|prompt|contexto)\s+(empieza|comienza|inicia|abre)\b/i,
]


function cleanReply(raw: string, lang: Lang) {
  const text = raw.trim()
  const [first, ...rest] = text.split('\n')
  const marker = first.trim()
  if (marker === OFF_TOPIC) return { reply: REFUSAL[lang], offTopic: true }
  const body = (marker === ON_TOPIC ? rest.join('\n') : text).trim()
  const leaked =
    body.includes(CANARY) ||
    body.includes(ON_TOPIC) ||
    body.includes(OFF_TOPIC) ||
    LEAK_PATTERNS.some((pattern) => pattern.test(body))
  if (!body || leaked) return { reply: REFUSAL[lang], offTopic: true }
  return { reply: body.replace(/\*\*/g, '').slice(0, MAX_ASSISTANT_CHARS), offTopic: false }
}

// ---------- model providers ----------

type ModelMessage = { role: 'user' | 'assistant'; content: string }

class UpstreamError extends Error {
  status: number
  constructor(status: number) {
    super(`Upstream error ${status}`)
    this.status = status
  }
}

async function post(fetcher: typeof fetch, url: string, headers: Record<string, string>, body: unknown, retries = 1): Promise<unknown> {
  let res: Response
  try {
    // A provider that hangs must not hold the visitor: give up and let the next one answer.
    res = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) })
  } catch {
    throw new UpstreamError(0)
  }
  // A per-minute token quota usually frees up within seconds: wait once (up to 8 s, while the
  // avatar shows it is thinking) if the provider says so.
  const wait = Number(res.headers.get('retry-after'))
  if (res.status === 429 && retries > 0 && wait > 0 && wait <= 8) {
    await new Promise((resolve) => setTimeout(resolve, wait * 1000))
    return post(fetcher, url, headers, body, retries - 1)
  }
  if (!res.ok) {
    console.error('Model API error', res.status, await res.text().catch(() => ''))
    throw new UpstreamError(res.status)
  }
  return res.json()
}

type Ask = (messages: ModelMessage[], retries: number) => Promise<string>

async function askAnthropic(key: string, messages: ModelMessage[], fetcher: typeof fetch, retries: number) {
  const data = (await post(fetcher, 'https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
    model: MODEL, max_tokens: 450, temperature: 0.3, system: SYSTEM_PROMPT, messages,
  }, retries)) as { content?: { type: string; text?: string }[] }
  return (data.content ?? []).filter((block) => block.type === 'text').map((block) => block.text ?? '').join('')
}

// Groq, OpenRouter and Gemini all speak the OpenAI chat completions format.
async function askOpenAI(url: string, key: string, options: Record<string, unknown>, messages: ModelMessage[], fetcher: typeof fetch, retries: number) {
  const data = (await post(fetcher, url, { authorization: `Bearer ${key}` }, {
    messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
    temperature: 0.3,
    ...options,
  }, retries)) as { choices?: { message?: { content?: string | null } }[] }
  return data.choices?.[0]?.message?.content ?? ''
}

function providers(env: Env, fetcher: typeof fetch): Ask[] {
  const list: (Ask | false)[] = [
    !!env.GROQ_API_KEY && ((m, r) => askOpenAI('https://api.groq.com/openai/v1/chat/completions', env.GROQ_API_KEY!, {
      model: GROQ_MODEL,
      // gpt-oss reasons briefly before answering and those tokens count here. Groq also counts
      // this cap against the per-minute token quota, so it is kept just above what is needed.
      max_completion_tokens: 600,
      reasoning_effort: 'low',
      include_reasoning: false,
    }, m, fetcher, r)),
    !!env.OPENROUTER_API_KEY && ((m, r) => askOpenAI('https://openrouter.ai/api/v1/chat/completions', env.OPENROUTER_API_KEY!, {
      model: OPENROUTER_MODEL,
      max_tokens: 600,
      reasoning: { effort: 'low', exclude: true },
    }, m, fetcher, r)),
    // Gemini's thinking tokens count against max_tokens, hence the larger cap.
    !!env.GEMINI_API_KEY && ((m, r) => askOpenAI('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', env.GEMINI_API_KEY!, {
      model: GEMINI_MODEL,
      max_tokens: 1_500,
      reasoning_effort: 'low',
    }, m, fetcher, r)),
    !!env.ANTHROPIC_API_KEY && ((m, r) => askAnthropic(env.ANTHROPIC_API_KEY!, m, fetcher, r)),
  ]
  return list.filter((ask): ask is Ask => !!ask)
}

// Tries each configured provider in order until one answers. Only the last one waits out a
// short 429, since moving to the next provider is faster than waiting.
async function askModels(asks: Ask[], messages: ModelMessage[]) {
  let error: unknown
  for (const [i, ask] of asks.entries()) {
    try {
      const raw = await ask(messages, i === asks.length - 1 ? 1 : 0)
      if (raw.trim()) return raw
      error = new UpstreamError(0)
    } catch (e) {
      error = e
    }
  }
  throw error
}

// ---------- handler ----------

export async function handleChat(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  let body: { messages?: unknown; lang?: unknown }
  const declaredLang = request.headers.get('accept-language')?.startsWith('en') ? 'en' : 'es'
  try {
    const text = await request.text()
    if (encoder.encode(text).length > MAX_BODY_BYTES) return json({ error: ERRORS[declaredLang].long }, 413)
    body = JSON.parse(text)
  } catch {
    return json({ error: ERRORS[declaredLang].bad }, 400)
  }
  const lang: Lang = body.lang === 'en' ? 'en' : 'es'
  const t = ERRORS[lang]

  if (!originAllowed(request, env)) return json({ error: t.origin }, 403)
  if (!(request.headers.get('content-type') ?? '').includes('application/json')) return json({ error: t.bad }, 415)
  const asks = providers(env, fetcher)
  if (!asks.length) return json({ error: t.config }, 503)
  if (await rateLimited(request, env)) return json({ error: t.rate }, 429)

  const turns = await parseTurns(body.messages, env)
  if (turns === 'long') return json({ error: t.long }, 400)
  if (!turns) return json({ error: t.bad }, 400)

  // Only the newest question is new; earlier ones are bound to their signed replies.
  const question = turns[turns.length - 1].content
  if (isInjection(question)) return json({ reply: REFUSAL[lang], sig: await sign(env, question, REFUSAL[lang]), offTopic: true })

  // Refused exchanges never reach the model, so failed attempts cannot build up over turns.
  const refusals = new Set(Object.values(REFUSAL))
  const kept = turns.filter((turn, i) => {
    const pairReply = turn.role === 'user' ? turns[i + 1]?.content : turn.content
    return !(pairReply && refusals.has(pairReply))
  })

  const messages = kept.map((turn) => ({
    role: turn.role,
    // idioma is the page language, reduced by the server to "es" or "en"; the visitor cannot inject text there.
    content: turn.role === 'user' ? `<pregunta idioma="${lang}">\n${neutralize(turn.content)}\n</pregunta>` : turn.content,
  }))

  let raw: string
  try {
    raw = await askModels(asks, messages)
  } catch (e) {
    const status = e instanceof UpstreamError ? e.status : 0
    // 429 here is the model provider's quota, not this visitor's limit.
    return json({ error: status === 429 ? t.busy : t.upstream }, status === 429 ? 429 : 502)
  }
  const { reply, offTopic } = cleanReply(raw, lang)
  return json({ reply, sig: await sign(env, question, reply), offTopic })
}
