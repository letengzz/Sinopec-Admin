import { describe, expect, it } from 'vitest';
import { compareContent, splitItems } from '../app/utils/content-compare';

describe('splitItems', () => {
  it('逗号模式同时识别中英文逗号，并去掉空白与空项', () => {
    expect(splitItems(' A, B，， C , ', 'comma')).toEqual(['A', 'B', 'C']);
  });

  it('换行模式识别 CRLF / LF / CR，粘在末尾的回车不多算一项', () => {
    expect(splitItems('A\r\nB\nC\rD\r\n', 'newline')).toEqual(['A', 'B', 'C', 'D']);
  });

  it('自定义分隔符按字面量切，重复项只留第一次', () => {
    expect(splitItems('A||B||A|| C ', 'custom', '||')).toEqual(['A', 'B', 'C']);
    expect(splitItems('a.b.c', 'custom', '.')).toEqual(['a', 'b', 'c']);
  });

  it('自定义分隔符为空时不切分，整段文本算一项', () => {
    expect(splitItems('A|B', 'custom', '')).toEqual(['A|B']);
  });

  it('空文本得到空数组', () => {
    expect(splitItems('  \n , \n ', 'comma')).toEqual([]);
  });
});

describe('compareContent', () => {
  it('相同 / 仅左 / 仅右按集合分类，计数就是数组长度', () => {
    const result = compareContent('A,B,C', 'B,C,D', 'comma');
    expect(result.common).toEqual(['B', 'C']);
    expect(result.leftOnly).toEqual(['A']);
    expect(result.rightOnly).toEqual(['D']);
  });

  it('两边完全不同时相同项为 0', () => {
    const result = compareContent('A', 'B', 'comma');
    expect(result.common).toEqual([]);
    expect(result.leftOnly).toEqual(['A']);
    expect(result.rightOnly).toEqual(['B']);
  });

  it('重复粘贴不放大计数', () => {
    const result = compareContent('A,A,B', 'A,C,C', 'comma');
    expect(result.common).toEqual(['A']);
    expect(result.leftOnly).toEqual(['B']);
    expect(result.rightOnly).toEqual(['C']);
  });

  it('保留各自原文顺序，大小写不同视为不同项', () => {
    const result = compareContent('b, a', 'a, b, A', 'comma');
    expect(result.common).toEqual(['b', 'a']);
    expect(result.rightOnly).toEqual(['A']);
  });

  it('两边都为空时三项都是 0', () => {
    const result = compareContent('', '\n\n', 'newline');
    expect(result).toEqual({ common: [], leftOnly: [], rightOnly: [] });
  });

  it('自定义模式用同一分隔符处理两侧', () => {
    const result = compareContent('张三;李四', '李四;王五', 'custom', ';');
    expect(result.common).toEqual(['李四']);
    expect(result.leftOnly).toEqual(['张三']);
    expect(result.rightOnly).toEqual(['王五']);
  });
});
