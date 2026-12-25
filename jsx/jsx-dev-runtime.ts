import {
  Fragment,
  jsx as createElement,
  type ElementType,
  type JsxElement,
  type Key,
  type Props,
} from "./index.ts"

export { Fragment }
export type { JSX } from "./index.ts"

/** Development JSX transform entry point. */
export function jsxDEV(
  type: ElementType,
  props?: Props | null,
  key?: Key | null,
  _isStaticChildren?: boolean,
  _source?: unknown,
  _self?: unknown,
): JsxElement {
  return createElement(type, props, key)
}

export const jsx = jsxDEV
export const jsxs = jsxDEV
