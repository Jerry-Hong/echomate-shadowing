/**
 * SSE（Server-Sent Events）的解析（v2.1-M3-1，TDD §6.2）。
 *
 * OpenAI 兼容的流式就是一串 SSE：每个事件一行 `data: {...}`，事件之间空行分隔，
 * 最后一个事件是 `data: [DONE]`。
 *
 * ## 为什么单独一个文件、而且只认字符串
 *
 * 它刻意**不碰 fetch、不碰 ReadableStream**：只有一个 `push(文本片段)`。
 * 这样"网络把一行切成两半"这类情况能在单测里**正面造出来**——
 * 而那正是这一层唯一真正难的事。拿真实流去测，切点由 TCP 决定，
 * 想验的那条路跑不跑到全凭运气。
 *
 * ⚠️ **分片边界和事件边界毫无关系。** 一个 TCP 包里可能有半条 `data:`、
 * 也可能有五条完整事件 + 半条。实测里"切在 `data:` 中间"是一定会发生的，
 * 而写错了的表现不是报错，是**讲解里随机少几个字**（JSON.parse 失败那一行被丢掉）。
 */

/** 流到一半结束时 `end()` 要不要把残留的行交出来：要，见它自己的注释 */
export class SseParser {
  /** 还没凑成一行的尾巴 */
  private tail = ''
  /** 当前事件已经收到的 data 行（SSE 规定多条 data 用 \n 拼） */
  private data: string[] = []

  /**
   * 喂一段文本，返回这一次**新凑齐**的事件载荷（不含 `data:` 前缀）。
   *
   * 行分隔符三种都认（`\n` / `\r\n` / `\r`）：RFC 允许，而且实测有网关发 `\r\n`。
   */
  push(text: string): string[] {
    const out: string[] = []
    this.tail += text

    for (;;) {
      const m = /\r\n|\n|\r/.exec(this.tail)
      if (!m) break
      const line = this.tail.slice(0, m.index)
      this.tail = this.tail.slice(m.index + m[0].length)
      const done = this.line(line)
      if (done !== null) out.push(done)
    }

    return out
  }

  /**
   * 流结束了，把残留的东西交出来。
   *
   * ⚠️ 这不是洁癖：有些兼容服务**最后一个事件后面不发空行**（也不发 `[DONE]`），
   * 流就那么断了。不在这里收尾的话，最后一段文字会永远卡在缓冲区里——
   * 表现是"讲解每次都少最后一句"，而且没有任何报错。
   */
  end(): string[] {
    const out: string[] = []
    if (this.tail) {
      const done = this.line(this.tail)
      this.tail = ''
      if (done !== null) out.push(done)
    }
    // 空行没来过，但 data 已经攒着了
    const rest = this.flush()
    if (rest !== null) out.push(rest)
    return out
  }

  /** 处理一行；返回一个完整事件的载荷，或者 null */
  private line(line: string): string | null {
    // 空行 = 事件结束，把攒着的 data 交出去
    if (line === '') return this.flush()

    /*
      注释行（以 `:` 开头）。各家用它发心跳（`: ping`、`: keep-alive`），
      丢掉就行——但⚠️**它算"流还活着"**，所以"卡住"的计时器是按
      收到字节重置的，不是按收到内容重置的（见 stream.ts 的 stallGuard）。
    */
    if (line.startsWith(':')) return null

    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    // `data: x` 和 `data:x` 都合法，冒号后至多吃掉一个空格
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    // 只关心 data。event / id / retry 这些字段 OpenAI 兼容流里用不到
    if (field === 'data') this.data.push(value)
    return null
  }

  private flush(): string | null {
    if (this.data.length === 0) return null
    const payload = this.data.join('\n')
    this.data = []
    return payload
  }
}

/**
 * 字节流 → 事件载荷。
 *
 * `TextDecoder` 开 `stream: true`：**多字节字符会被切开**。
 * 中文讲解里一个汉字 3 个字节，不开流式解码的话，切在汉字中间的那一下
 * 会解出一个 `�`——而且只在网络刚好那么切的时候出现。
 */
export async function* sseEvents(bytes: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const parser = new SseParser()
  const decoder = new TextDecoder()

  for await (const chunk of bytes) {
    for (const payload of parser.push(decoder.decode(chunk, { stream: true }))) {
      yield payload
    }
  }
  for (const payload of parser.end()) yield payload
}
