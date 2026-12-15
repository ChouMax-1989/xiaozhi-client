function fold(text: string) {
  return text.normalize("NFKC").toLocaleLowerCase();
}

export function searchTerms(query = "") {
  return fold(query).split(/\s+/u).filter(Boolean);
}

export function matchesTerms(text: string, terms: string[]) {
  const searchable = fold(text);
  return terms.every((term) => searchable.includes(term));
}

// 归一化可能改变字符长度，回读位置必须使用原文的 UTF-16 偏移。
export function excerptStart(content: string, term: string) {
  let index = fold(content).indexOf(term);
  if (index < 0) return 0;
  if (fold(content.slice(index, index + term.length)) !== term) {
    let low = 0;
    let high = content.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fold(content.slice(0, mid)).length <= index) low = mid;
      else high = mid - 1;
    }
    index = low;
  }
  let start = Math.max(0, index - 32);
  if (/[\uDC00-\uDFFF]/u.test(content.charAt(start))) start++;
  return start;
}
