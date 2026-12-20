/**
 * The two shaping helpers ship no types. These declarations cover exactly the
 * surface the waybill uses; anything else stays untyped on purpose.
 */
declare module 'bidi-js' {
  interface EmbeddingLevels {
    levels: Uint8Array;
  }
  interface Bidi {
    getEmbeddingLevels(text: string, baseDirection?: 'ltr' | 'rtl'): EmbeddingLevels;
    getReorderedString(text: string, embeddingLevels: EmbeddingLevels): string;
  }
  export default function bidiFactory(): Bidi;
}

declare module 'arabic-persian-reshaper' {
  interface Shaper {
    convertArabic(text: string): string;
  }
  const shapers: { PersianShaper: Shaper; ArabicShaper: Shaper };
  export default shapers;
}
