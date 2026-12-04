/**
 * 内容对比的纯逻辑：按分隔符把两侧文本拆成条目，再做集合对比。
 *
 * 口径（和工具箱页面保持一致，改这里之前先想清楚会不会改变用户看到的计数）：
 *   · 中英文逗号、换行（含 CRLF）都是内置分隔符，自定义分隔符按**字面量**切，
 *     不走正则，输入 `.` / `|` 这类字符不会被误当成通配符；
 *   · 每一项 trim 后比较，空项直接丢掉 —— 粘贴文本首尾多一个回车不该凭空多出一项；
 *   · 两侧各自去重（保留首次出现的顺序），所以「相同 / 仅左 / 仅右」是集合口径，
 *     同一项重复粘贴三次仍然只算一项。
 */

export type CompareDelimiter = 'comma' | 'newline' | 'custom';

export interface ContentCompareResult {
  /** 两边都出现 */
  common: string[];
  /** 只在左侧出现 */
  leftOnly: string[];
  /** 只在右侧出现 */
  rightOnly: string[];
}

/** 自定义模式没填分隔符时不切分，整段文本算一项。页面会先拦截这种输入。 */
function separatorOf(mode: CompareDelimiter, custom: string): string | RegExp {
  if (mode === 'comma') return /[,，]/;
  if (mode === 'newline') return /\r\n|\r|\n/;
  // 不能用空字符串：'A|B'.split('') 会拆成单个字符，而不是「不切分」。
  return custom || /(?!)/;
}

/** 拆分 + 去空白 + 丢弃空项 + 去重，顺序按原文首次出现。 */
export function splitItems(raw: string, mode: CompareDelimiter, custom = ''): string[] {
  const parts = raw.split(separatorOf(mode, custom));
  const seen = new Set<string>();
  const items: string[] = [];

  for (const part of parts) {
    const item = part.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    items.push(item);
  }
  return items;
}

/**
 * 用同一套分隔规则对比两侧文本。结果数组都已去重，长度就是页面上的「N 项」。
 */
export function compareContent(
  left: string,
  right: string,
  mode: CompareDelimiter,
  custom = '',
): ContentCompareResult {
  const leftItems = splitItems(left, mode, custom);
  const rightItems = splitItems(right, mode, custom);
  const leftSet = new Set(leftItems);
  const rightSet = new Set(rightItems);

  return {
    common: leftItems.filter((item) => rightSet.has(item)),
    leftOnly: leftItems.filter((item) => !rightSet.has(item)),
    rightOnly: rightItems.filter((item) => !leftSet.has(item)),
  };
}
