import { describe, expect, test } from "bun:test"
import {
  Fragment,
  htmlResponse,
  renderToReadableStream,
  renderToString,
  type Renderable,
} from "./index.ts"
import { jsxDEV } from "./jsx-dev-runtime.ts"

function Card({ title, children }: { title: string; children?: Renderable }) {
  return (
    <section class="card" data-title={title}>
      <h1>{title}</h1>
      {children}
    </section>
  )
}

describe("Bun JSX transform (jsxImportSource: mushiki/jsx)", () => {
  test("renders intrinsic elements, components, fragments, and children", () => {
    const view = (
      <>
        <div id="app" className="box" data-count={2} hidden={false}>
          Hello {"<world>"}
          {[1, 2, 3].map((n) => (
            <span key={n}>{n}</span>
          ))}
        </div>
        <Card title="Title <x>">
          <p style={{ color: "red", fontSize: 14 }}>body</p>
        </Card>
        <input disabled value={"<value>"} />
        <br />
      </>
    )
    expect(renderToString(view)).toBe(
      '<div id="app" class="box" data-count="2">Hello &lt;world&gt;<span>1</span><span>2</span><span>3</span></div>' +
        '<section class="card" data-title="Title &lt;x&gt;"><h1>Title &lt;x&gt;</h1><p style="color:red;font-size:14px">body</p></section>' +
        '<input disabled="" value="&lt;value&gt;"/><br/>',
    )
  })

  test("supports Fragment directly and async components in streaming", async () => {
    const fragment = (
      <Fragment>
        <b>a</b>
        <i>b</i>
      </Fragment>
    )
    expect(renderToString(fragment)).toBe("<b>a</b><i>b</i>")

    async function AsyncGreeting({ name }: { name: string }) {
      await Promise.resolve()
      return <p>Hello {name}</p>
    }
    const stream = renderToReadableStream(<AsyncGreeting name={"<you>"} />)
    expect(await new Response(stream).text()).toBe("<p>Hello &lt;you&gt;</p>")
  })

  test("htmlResponse integrates with JSX and the dev runtime entry exists", async () => {
    const res = htmlResponse(<h1>Hello</h1>, { status: 202 })
    expect(res.status).toBe(202)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(await res.text()).toBe("<h1>Hello</h1>")

    const dev = jsxDEV("div", { id: "dev", children: "x" }, "key")
    expect(dev.key).toBe("key")
    expect(renderToString(dev)).toBe('<div id="dev">x</div>')
  })
})
