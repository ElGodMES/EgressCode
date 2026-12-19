import { expect, it, vi } from "vite-plus/test";
import { maskBroadcastText } from "./useBroadcastMode";

it("masks pasted and streamed credentials without editing the underlying message", async () => {
  const editor = document.createElement("p");
  editor.contentEditable = "true";
  editor.textContent = "Contact demo@example.org";
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const field = document.createElement("input");
  document.body.append(field);
  using _field = { [Symbol.dispose]: () => field.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const expectFieldMasked = (masked: boolean) =>
    vi.waitFor(() => expect(field.hasAttribute("data-broadcast-mask")).toBe(masked));
  field.setAttribute("value", "192.0.2.1");
  await expectFieldMasked(true);
  field.removeAttribute("value");
  await expectFieldMasked(false);
  field.value = "demo@example.org";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(true);
  field.value = "public";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(false);
  const expectMasked = (...expected: string[]) =>
    vi.waitFor(() => {
      const masked = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
      );
      expect(masked).toEqual(expected);
    });
  await expectMasked("demo@example.org");
  const text = document.createTextNode(" at 192.0.2.1");
  editor.append(text);
  await expectMasked("demo@example.org", "192.0.2.1");
  text.data = " sk-ant-api03-fakeSecret";
  await expectMasked("demo@example.org", "sk-ant-api03-fakeSecret");
  await vi.waitFor(() =>
    expect(editor.textContent).toBe("Contact demo@example.org sk-ant-api03-fakeSecret"),
  );
  const suffix = document.createElement("strong");
  suffix.textContent = "example.org";
  editor.replaceChildren("demo@", suffix);
  await expectMasked("demo@", "example.org");
  const preview = document.createElement("div");
  const shadow = preview.attachShadow({ mode: "open" });
  shadow.innerHTML = "<div data-line><span>file@</span><span>example.org</span></div>";
  editor.replaceWith(preview);
  await expectMasked("file@", "example.org");
  const price = document.createElement("span");
  const amount = document.createTextNode("12.50");
  price.append(amount, " USD");
  shadow.replaceChildren(price);
  await expectMasked("12.50", " USD");
  amount.data = "8.00";
  await expectMasked("8.00", " USD");
  shadow.textContent = "Bearer abcdefgh1234";
  await expectMasked("Bearer abcdefgh1234");
  shadow.textContent = "api_key=secret123456";
  await expectMasked("api_key=secret123456");
  shadow.textContent = "192.0.2.1";
  await expectMasked("192.0.2.1");
  preview.remove();
  await expectMasked();
});

it("falls back to data-broadcast-mask when CSS highlights are unavailable and clears on stop", async () => {
  const block = document.createElement("p");
  block.textContent = "demo@example.org";
  document.body.append(block);
  using _block = { [Symbol.dispose]: () => block.remove() };
  const original = Object.getOwnPropertyDescriptor(window.CSS, "highlights");
  Object.defineProperty(window.CSS, "highlights", { value: undefined, configurable: true });
  using _restore = {
    [Symbol.dispose]: () => {
      if (original) Object.defineProperty(window.CSS, "highlights", original);
      else delete (window.CSS as { highlights?: unknown }).highlights;
    },
  };
  const stop = maskBroadcastText(document);
  await vi.waitFor(() => expect(block.hasAttribute("data-broadcast-mask")).toBe(true));
  expect(block.textContent).toBe("demo@example.org");
  stop?.();
  expect(block.hasAttribute("data-broadcast-mask")).toBe(false);
});

it("masks direct shadow-root text in fallback mode and restores on update and stop", async () => {
  const host = document.createElement("div");
  const lightText = document.createTextNode("public");
  host.append(lightText);
  const shadow = host.attachShadow({ mode: "open" });
  shadow.textContent = "demo@example.org";
  document.body.append(host);
  using _host = { [Symbol.dispose]: () => host.remove() };
  const lateHost = document.createElement("div");
  document.body.append(lateHost);
  using _lateHost = { [Symbol.dispose]: () => lateHost.remove() };
  const original = Object.getOwnPropertyDescriptor(window.CSS, "highlights");
  Object.defineProperty(window.CSS, "highlights", { value: undefined, configurable: true });
  using _restore = {
    [Symbol.dispose]: () => {
      if (original) Object.defineProperty(window.CSS, "highlights", original);
      else delete (window.CSS as { highlights?: unknown }).highlights;
    },
  };
  let stop: (() => void) | undefined;
  using _stop = { [Symbol.dispose]: () => stop?.() };
  stop = maskBroadcastText(document);
  await vi.waitFor(() => {
    expect(host.hasAttribute("data-broadcast-mask")).toBe(true);
    expect(getComputedStyle(host).clipPath).toBe("inset(50%)");
  });
  expect(shadow.textContent).toBe("demo@example.org");
  shadow.textContent = "public";
  await vi.waitFor(() => {
    expect(host.hasAttribute("data-broadcast-mask")).toBe(false);
    expect(getComputedStyle(host).clipPath).toBe("none");
  });
  lightText.data = "demo@example.org";
  shadow.textContent = "192.0.2.1";
  await vi.waitFor(() => expect(host.hasAttribute("data-broadcast-mask")).toBe(true));
  shadow.textContent = "public";
  await vi.waitFor(() => {
    expect(host.hasAttribute("data-broadcast-mask")).toBe(true);
    expect(getComputedStyle(host).clipPath).toBe("inset(50%)");
  });
  lightText.data = "public";
  await vi.waitFor(() => expect(host.hasAttribute("data-broadcast-mask")).toBe(false));
  shadow.textContent = "192.0.2.1";
  const lateShadow = lateHost.attachShadow({ mode: "open" });
  lateShadow.textContent = "fallback@example.org";
  await vi.waitFor(() => {
    expect(host.hasAttribute("data-broadcast-mask")).toBe(true);
    expect(lateHost.hasAttribute("data-broadcast-mask")).toBe(true);
    expect(getComputedStyle(lateHost).clipPath).toBe("inset(50%)");
  });
  expect(lateShadow.textContent).toBe("fallback@example.org");
  stop?.();
  stop = undefined;
  expect(host.hasAttribute("data-broadcast-mask")).toBe(false);
  expect(getComputedStyle(host).clipPath).toBe("none");
  expect(lateHost.hasAttribute("data-broadcast-mask")).toBe(false);
  expect(getComputedStyle(lateHost).clipPath).toBe("none");
  expect(shadow.textContent).toBe("192.0.2.1");
  expect(lateShadow.textContent).toBe("fallback@example.org");
  expect(lateShadow.adoptedStyleSheets).toHaveLength(0);
});

it("observes open shadow roots attached after their host was scanned and cleans up on stop", async () => {
  const originalAttachShadow = Element.prototype.attachShadow;
  const host = document.createElement("div");
  document.body.append(host);
  using _host = { [Symbol.dispose]: () => host.remove() };
  let stop: (() => void) | undefined;
  using _stop = { [Symbol.dispose]: () => stop?.() };
  stop = maskBroadcastText(document);
  const expectMasked = (...expected: string[]) =>
    vi.waitFor(() => {
      const masked = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
      );
      expect(masked).toEqual(expected);
    });
  const shadow = host.attachShadow({ mode: "open" });
  shadow.textContent = "late@example.org";
  await expectMasked("late@example.org");
  expect(shadow.adoptedStyleSheets.length).toBeGreaterThan(0);
  expect(shadow.textContent).toBe("late@example.org");
  const line = document.createElement("div");
  line.setAttribute("data-line", "");
  line.textContent = "sk-ant-api03-lateSecret";
  const innerHost = document.createElement("div");
  shadow.replaceChildren(line, innerHost);
  await expectMasked("sk-ant-api03-lateSecret");
  const innerShadow = innerHost.attachShadow({ mode: "open" });
  innerShadow.textContent = "192.0.2.1";
  await expectMasked("sk-ant-api03-lateSecret", "192.0.2.1");
  expect(innerShadow.adoptedStyleSheets.length).toBeGreaterThan(0);
  stop?.();
  stop = undefined;
  expect(Element.prototype.attachShadow).toBe(originalAttachShadow);
  expect(shadow.adoptedStyleSheets).toHaveLength(0);
  expect(innerShadow.adoptedStyleSheets).toHaveLength(0);
  expect(CSS.highlights.get("broadcast")).toBeUndefined();
  const postStopHost = document.createElement("div");
  document.body.append(postStopHost);
  using _postStopHost = { [Symbol.dispose]: () => postStopHost.remove() };
  const postStopShadow = postStopHost.attachShadow({ mode: "open" });
  postStopShadow.textContent = "after@example.org";
  expect(postStopShadow.adoptedStyleSheets).toHaveLength(0);
  expect(CSS.highlights.get("broadcast")).toBeUndefined();
});
