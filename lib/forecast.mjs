// كم دقيقة ترجمة تكفيها حصة اليوم: يحوّل التوكنز إلى وقت مقروء (دقائق/ساعات) بدل «حلقة».
//
// الحلقة ليست وحدة قياس أمينة: حلقة أنمي 22 دقيقة، ومسلسل دراما 45، وفيلم ساعتان — وكلها تختلف في كثافة الحوار.
// الوحدة الأمينة هي **دقيقة من الترجمة**، وتُقاس بشيئين يملكهما ترجمان فعلًا:
//   1) متوسط التوكنز للدقيقة، من ترجمات هذا المستخدم نفسه (تقرير الشهر يحفظ السطور والتوكنز).
//   2) تقدير افتراضي حين لا يوجد سجل بعد، مبني على بنية الطلبات هنا: نص كل سطر + سياق قبله وبعده + تعليمات النظام
//      + موجز الأسماء (مرة واحدة) + ملاحظات المترجم (مرة واحدة).

// ───────────────────────── ما يكلّفه المشروع، بالتوكنز ─────────────────────────

export const DEFAULTS = {
  charsPerToken: 4,        // نص إنجليزي عادي في نموذج OpenAI: ~4 أحرف للتوكن
  cuesPerMinute: 13,       // ترجمة احترافية: ~780 سطرًا في ساعة
  charsPerCue: 36,         // متوسط طول سطر الترجمة الإنجليزي
  contextCues: 6,          // context_before (4) + context_after (3) تقريبًا
  promptTokens: 420,       // تعليمات النظام كاملة (systemPrompt)
  batchOverhead: 60,       // مفاتيح JSON والأقواس لكل طلب
  briefTokens: 12_000,     // BRIEF_CHARS / 4 — يُرسل مرة واحدة قبل الترجمة
  notesTokens: 9_000,      // ملاحظات المترجم: حتى 500 سطر مرة واحدة في النهاية
  outputPerChar: 0.5,      // العربية تُخرج توكنز أقل من الإنجليزية لنفس المعنى
  replyOverhead: 30,       // سطر زائد أو قوس يستدركه النموذج
  reasoningShare: 0,       // حصة توكنز التفكير من الخرج (o-series و gpt-5 thinking)
  retries: 0.12,           // إعادة المحاولة عند الرفض/الانقطاع (تجريبيًا ~12%)
  referenceMinutes: 22,    // متوسط دقيقة الفيديو يُقاس على حلقة قياسية؛ التكاليف الثابتة تُقسَّم عليها
}

// توكنز الخرج لكل حرف عربي: العربية ~2 حرفًا للتوكن، لكن الترجمة أقصر من الأصل ⇒ نصف توكن لكل حرف إنجليزي.
const outPerChar = o => (o.outputPerChar ?? DEFAULTS.outputPerChar)

// طلب واحد لدفعة من السطور: دخول = تعليمات + JSON + السطور + السياق، خرج = الترجمة
const batchCost = (lines, o) => {
  const input = o.promptTokens + o.batchOverhead + lines * (o.contextCues * o.charsPerCue / o.charsPerToken + o.charsPerCue / o.charsPerToken)
  return { p: input, c: lines * (o.charsPerCue * outPerChar(o) + o.replyOverhead) }
}

// حلقة/فيلم بالكامل: موجز + دفعات + ملاحظات، مضروبة في معدّل إعادة المحاولة.
export const projectCost = (minutes, options = {}) => {
  const o = { ...DEFAULTS, ...options }
  const lines = Math.max(1, Math.round(minutes * o.cuesPerMinute))
  const batches = Math.max(1, Math.ceil(lines / (o.batchSize || 80)))
  const perBatch = batchCost(lines / batches, o)
  const p = o.briefTokens + batches * perBatch.p
  const c = (batches * perBatch.c + o.notesTokens) * (1 + (o.reasoningShare || 0))
  const retry = 1 + o.retries
  return { lines, p: Math.round(p * retry), c: Math.round(c * retry), total: Math.round((p + c) * retry) }
}

// ───────────────────────── الحصة ⇄ الوقت ─────────────────────────

// متوسط التوكنز لكل دقيقة ترجمة، من سجل المستخدم إن وُجد، وإلا من التقدير.
// التقدير يقسم تكلفة حلقة قياسية (22 دقيقة) على مدتها، فتظهر التكاليف الثابتة (قراءة الأسماء + ملاحظات المترجم) موزّعة.
// report: { lines, tokensP, tokensC, withUsage } — كما يحفظه تقرير الشهر.
export const perMinute = (options = {}, report = null) => {
  const o = { ...DEFAULTS, ...options }
  const lines = Number(report?.lines) || 0
  const tokens = (Number(report?.tokensP) || 0) + (Number(report?.tokensC) || 0)
  const measured = lines >= 100 && tokens > 0 && Number(report?.withUsage) > 0
  if (measured) return { tokens: tokens / (lines / o.cuesPerMinute), measured: true, samples: lines }
  return { tokens: projectCost(o.referenceMinutes, o).total / o.referenceMinutes, measured: false, samples: 0 }
}

// كم دقيقة (وليس حلقة) تكفيها حصة يومية، وكم توكنز تبقى معك.
export const minutesFor = (tokens, options = {}, report = null) => {
  const per = perMinute(options, report)
  const minutes = tokens / per.tokens
  return { minutes, tokensPerMinute: per.tokens, measured: per.measured, samples: per.samples }
}

// الجملة التي تظهر للمستخدم: «حوالي 9 ساعات و20 دقيقة (≈25 حلقة 22 دقيقة، أو 12 حلقة 45 دقيقة)»
const arabicNumber = n => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString('ar-u-nu-arab')

export const clocks = minutes => {
  if (!Number.isFinite(minutes) || minutes <= 0) return { text: 'لا شيء', hours: 0, mins: 0 }
  const total = Math.round(minutes)
  const hours = Math.floor(total / 60)
  const mins = total % 60
  const text = hours && mins ? `${arabicNumber(hours)} ساعة و${arabicNumber(mins)} دقيقة`
    : hours ? `${arabicNumber(hours)} ساعة`
    : `${arabicNumber(mins)} دقيقة`
  return { text, hours, mins, total }
}

// كل الوحدات الثلاث معًا، للعرض في الصفحة والتقارير.
export const readable = (tokens, options = {}, report = null) => {
  const { minutes, tokensPerMinute, measured, samples } = minutesFor(tokens, options, report)
  return {
    minutes, tokensPerMinute, measured, samples,
    text: clocks(minutes).text,
    episodes: { short: minutes / 22, standard: minutes / 45, film: minutes / 100 },
  }
}
