/**
 * 最小 UBL XML 解析器。
 * 试点只处理 contracts/business.md 列出的标准子集字段，因此不引入第三方依赖，
 * 仅支持命名空间声明、元素、文本与属性，足以解析 examples/ 中的 UBL 报文。
 * 报文按根元素命名空间局部名与 CustomizationID 标识，而不是文件名。
 */

export type UblNode = {
  /** 去掉命名空间前缀的元素局部名，例如 OrderLine、ID */
  local: string;
  /** 原始限定名 */
  qualified: string;
  attrs: Record<string, string>;
  children: UblNode[];
  text: string;
};

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_.:-]/;

class Scanner {
  i = 0;
  readonly xml: string;

  constructor(xml: string) {
    this.xml = xml;
  }

  /** 跳过声明、注释、处理指令与空白，返回是否到达末尾 */
  skipMisc(): boolean {
    while (this.i < this.xml.length) {
      if (this.xml.startsWith('<?', this.i)) {
        const end = this.xml.indexOf('?>', this.i);
        if (end < 0) throw new Error('UBL 解析失败：缺少处理指令结束符');
        this.i = end + 2;
      } else if (this.xml.startsWith('<!--', this.i)) {
        const end = this.xml.indexOf('-->', this.i + 4);
        if (end < 0) throw new Error('UBL 解析失败：缺少注释结束符');
        this.i = end + 3;
      } else if (this.xml.startsWith('<!', this.i)) {
        // DTD / CDATA 段标记；试点报文不含 DTD，安全跳过整段声明
        const end = this.xml.indexOf('>', this.i);
        if (end < 0) throw new Error('UBL 解析失败：非法声明段');
        this.i = end + 1;
      } else if (/\s/.test(this.xml[this.i] ?? '')) {
        this.i += 1;
      } else {
        return false;
      }
    }
    return true;
  }

  parseName(): string {
    const start = this.i;
    if (!NAME_START.test(this.xml[this.i] ?? '') && (this.xml[this.i] ?? '') !== ':') {
      throw new Error('UBL 解析失败：非法元素名起始');
    }
    this.i += 1;
    while (this.i < this.xml.length && NAME_CHAR.test(this.xml[this.i] ?? '')) this.i += 1;
    return this.xml.slice(start, this.i);
  }

  parseAttributes(): Record<string, string> {
    const attrs: Record<string, string> = {};
    for (;;) {
      while (this.i < this.xml.length && /\s/.test(this.xml[this.i] ?? '')) this.i += 1;
      if (this.xml[this.i] === '>' || this.xml.startsWith('/>', this.i)) return attrs;
      const name = this.parseName();
      while (this.i < this.xml.length && /\s/.test(this.xml[this.i] ?? '')) this.i += 1;
      if (this.xml[this.i] !== '=') throw new Error(`UBL 解析失败：属性 ${name} 缺少赋值`);
      this.i += 1;
      const quote = this.xml[this.i];
      if (quote !== '"' && quote !== "'") throw new Error(`UBL 解析失败：属性 ${name} 缺少引号`);
      this.i += 1;
      const valueStart = this.i;
      const valueEnd = this.xml.indexOf(quote, this.i);
      if (valueEnd < 0) throw new Error(`UBL 解析失败：属性 ${name} 未闭合`);
      attrs[name] = decodeEntities(this.xml.slice(valueStart, valueEnd));
      this.i = valueEnd + 1;
    }
  }

  parseElement(): UblNode {
    if (this.xml[this.i] !== '<') throw new Error('UBL 解析失败：期望元素起始');
    this.i += 1;
    const qualified = this.parseName();
    const attrs = this.parseAttributes();
    const node: UblNode = { local: localName(qualified), qualified, attrs, children: [], text: '' };
    if (this.xml.startsWith('/>', this.i)) {
      this.i += 2;
      return node;
    }
    if (this.xml[this.i] !== '>') throw new Error('UBL 解析失败：元素头未闭合');
    this.i += 1;
    const textParts: string[] = [];
    for (;;) {
      if (this.xml.startsWith('</', this.i)) {
        this.i += 2;
        const close = this.parseName();
        if (localName(close) !== node.local) throw new Error(`UBL 解析失败：元素 ${qualified} 闭合不匹配`);
        while (this.i < this.xml.length && this.xml[this.i] !== '>') this.i += 1;
        this.i += 1;
        node.text = textParts.join('').trim();
        return node;
      }
      if (this.xml[this.i] === '<') {
        if (this.xml.startsWith('<!--', this.i)) {
          const end = this.xml.indexOf('-->', this.i + 4);
          this.i = end < 0 ? this.xml.length : end + 3;
          continue;
        }
        node.children.push(this.parseElement());
      } else {
        const next = this.xml.indexOf('<', this.i);
        if (next < 0) throw new Error('UBL 解析失败：缺少元素结束符');
        textParts.push(decodeEntities(this.xml.slice(this.i, next)));
        this.i = next;
      }
    }
  }
}

function decodeEntities(raw: string): string {
  return raw
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function localName(qualified: string): string {
  const at = qualified.indexOf(':');
  return at < 0 ? qualified : qualified.slice(at + 1);
}

/** 解析整份 UBL 报文，返回根元素 */
export function parseUbl(xml: string): UblNode {
  const scanner = new Scanner(xml.trim());
  if (scanner.skipMisc()) throw new Error('UBL 解析失败：空报文');
  const root = scanner.parseElement();
  scanner.skipMisc();
  if (scanner.i < scanner.xml.length) throw new Error('UBL 解析失败：根元素后仍有内容');
  return root;
}

/** 取第一个匹配局部名的直接子元素 */
export function child(node: UblNode, local: string): UblNode | undefined {
  return node.children.find(c => c.local === local);
}

/** 取所有匹配局部名的直接子元素 */
export function children(node: UblNode, local: string): UblNode[] {
  return node.children.filter(c => c.local === local);
}

/** 深层查找第一个匹配局部名的后代 */
export function findFirst(node: UblNode, local: string): UblNode | undefined {
  for (const c of node.children) {
    if (c.local === local) return c;
    const deeper = findFirst(c, local);
    if (deeper) return deeper;
  }
  return undefined;
}

/** 直接子元素文本，缺失返回 undefined */
export function childText(node: UblNode, local: string): string | undefined {
  return child(node, local)?.text || undefined;
}

/** 深层文本，缺失返回 undefined */
export function findText(node: UblNode, local: string): string | undefined {
  return findFirst(node, local)?.text || undefined;
}

/** 深层收集全部匹配局部名的后代元素 */
export function findAll(node: UblNode, local: string): UblNode[] {
  const out: UblNode[] = [];
  const walk = (n: UblNode) => {
    for (const c of n.children) {
      if (c.local === local) out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
}

/** 读取带 schemeID 的 EndpointID，统一为 `0088:xxxx` 形式 */
export function endpointId(partyNode: UblNode): string {
  const ep = findFirst(partyNode, 'EndpointID');
  if (!ep) throw new Error('UBL 解析失败：缺少 EndpointID');
  const scheme = ep.attrs.schemeID;
  return scheme ? `${scheme}:${ep.text}` : ep.text;
}
