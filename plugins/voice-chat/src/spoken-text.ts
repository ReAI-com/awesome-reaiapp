/**
 * 口语化文本清洗与首句流式切分器：
 * 确保送入 TTS 的永远是干净、自然、无 Markdown 符号的口语句子，
 * 并在第一小句逗号到达时立即切片发声，最大化压缩首字延迟。
 */
export function sanitizeForSpeech(raw: string): string {
  if (!raw) return "";
  let text = raw;
  // 剔除推理模型的 <think>...</think> 块（包括流式未闭合前缀）
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, " ");
  text = text.replace(/<think>[\s\S]*$/gi, " ");
  // 代码块替换为简短口语提示或移除语法包裹
  text = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
  text = text.replace(/`([^`]+)`/g, "$1");
  // Markdown 链接保留可读文字
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // 移除裸 URL
  text = text.replace(/https?:\/\/\S+/gi, "");
  // 移除标题号、引用符、粗斜体星号与列表前缀
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s{0,3}>\s+/gm, "");
  text = text.replace(/^\s*[-*+]\s+/gm, "");
  text = text.replace(/^\s*\d+\.\s+/gm, "");
  text = text.replace(/(\*\*|__|\*|_|\~\~)/g, "");
  // 合并空白与换行（句末已有标点时不重复补逗号）
  text = text.replace(/([。！？!?；;，,、：:])\s*\r?\n+\s*/g, "$1 ");
  text = text.replace(/\r?\n+/g, "，");
  text = text.replace(/，{2,}/g, "，");
  text = text.replace(/\s{2,}/g, " ");
  return text.trim();
}

const STRONG_PUNCT = /[。！？!?；;\n]/;
const CLAUSE_PUNCT = /[，,、：:。！？!?；;\n]/;

/**
 * 增量流式分句缓冲：
 * - 第一句只要 >= 4 个有效字符且遇到逗号/句号即刻切出，让用户立刻听到回应；
 * - 后续分句按句末强标点（或 >= 14 字的子句标点）切分，兼顾韵律连贯度。
 */
export class ClauseStreamBuffer {
  private pending = "";
  private emittedCount = 0;

  pushDelta(delta: string, clauseStreaming: boolean): string[] {
    if (!delta) return [];
    this.pending += delta;
    // 若包含未闭合的 <think> 标签，等待闭合后再切分
    if (/<think>(?![\s\S]*<\/think>)/i.test(this.pending)) {
      return [];
    }
    if (/<think>/i.test(this.pending)) {
      this.pending = this.pending.replace(/<think>[\s\S]*?<\/think>/gi, "");
    }

    // 先去掉完整代码块。遇到分批到达的围栏时保留缓冲，防止按代码内标点提前播报。
    this.pending = this.pending.replace(/```[\s\S]*?```/g, " ");
    if (this.pending.includes("```")) return [];

    const out: string[] = [];
    for (;;) {
      const splitIndex = this.findNextSplitIndex(clauseStreaming);
      if (splitIndex < 0) break;
      const rawSlice = this.pending.slice(0, splitIndex + 1);
      this.pending = this.pending.slice(splitIndex + 1);
      const cleaned = sanitizeForSpeech(rawSlice);
      if (this.hasSpeakableChars(cleaned)) {
        out.push(cleaned);
        this.emittedCount += 1;
      }
    }
    return out;
  }

  flush(): string[] {
    const tail = sanitizeForSpeech(this.pending);
    this.pending = "";
    if (!this.hasSpeakableChars(tail)) return [];
    this.emittedCount += 1;
    return [tail];
  }

  private hasSpeakableChars(text: string): boolean {
    return /[\p{L}\p{N}]/u.test(text);
  }

  private findNextSplitIndex(clauseStreaming: boolean): number {
    const text = this.pending;
    if (!text) return -1;

    const minLen = clauseStreaming ? (this.emittedCount === 0 ? 2 : 12) : 18;
    const matcher = clauseStreaming ? CLAUSE_PUNCT : STRONG_PUNCT;

    let visibleCount = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (/[\p{L}\p{N}]/u.test(ch)) {
        visibleCount += 1;
      }
      if (visibleCount < minLen) continue;
      if (STRONG_PUNCT.test(ch) || (matcher.test(ch) && (this.emittedCount === 0 || visibleCount >= 12))) {
        // 避免切在小数点上（如 3.14）
        if (ch === "." && i > 0 && i + 1 < text.length && /\d/.test(text[i - 1]!) && /\d/.test(text[i + 1]!)) {
          continue;
        }
        return i;
      }
    }
    return -1;
  }
}

function compactTranscript(text: string): string {
  return text.replace(/[\p{P}\p{S}\s]/gu, "").toLowerCase();
}

const NOISE_HALLUCINATIONS = new Set([
  "字幕由amara.org社区提供",
  "谢谢大家",
  "感谢观看",
  "字幕制作",
  "thank you for watching",
].map(compactTranscript));

/** 判断本地 STT 转写结果是否为有效人声语义（过滤空白、纯标点与常见静音幻觉）。 */
export function isMeaningfulTranscript(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const compact = compactTranscript(trimmed);
  if (!compact) return false;
  if (NOISE_HALLUCINATIONS.has(compact)) return false;
  return true;
}
