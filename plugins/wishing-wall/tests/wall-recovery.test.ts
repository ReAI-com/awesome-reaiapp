import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AppContext } from "@reai/app-sdk/v1";
import { mountWishingWallView } from "../src/wishing-wall-view";
import { HOME_CACHE_KEY, STORE_KEY } from "../src/types";

let ownsDom = false;
beforeAll(() => {
  if (typeof document === "undefined") {
    GlobalRegistrator.register();
    ownsDom = true;
  }
});
afterAll(() => { if (ownsDom) GlobalRegistrator.unregister(); });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function mount(
  get: (key: string) => Promise<string | undefined>,
  fetch: (url: string) => Promise<Response> = async () => new Response(null, { status: 503 }),
) {
  const writes: string[] = [];
  const store = {
    get,
    set: async (key: string, value: string) => { if (key === STORE_KEY) writes.push(value); },
    delete: async () => {},
  };
  const root = document.createElement("div");
  const view = mountWishingWallView(root, {
    storage: { private: () => store },
    http: { fetch },
  } as unknown as AppContext);
  const input = root.querySelector<HTMLTextAreaElement>(".ww-textarea")!;
  const post = root.querySelector<HTMLButtonElement>(".ww-post-btn")!;
  const edit = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  return { root, view, input, post, edit, writes };
}

test("读取本地草稿出错时禁止覆盖，重试读取后保留以前的草稿", async () => {
  let attempts = 0;
  const { root, view, post, edit, writes } = mount(async (key) => {
    if (key !== STORE_KEY) return;
    if (++attempts === 1) throw new Error("storage unavailable");
    return JSON.stringify([{ id: "old", text: "旧草稿", category: "work", nickname: "作者", createdAt: 1 }]);
  });
  await tick();
  edit("新草稿");
  expect(post.disabled).toBe(true);
  expect(writes).toHaveLength(0);
  root.querySelector<HTMLButtonElement>(".ww-retry-drafts")!.click();
  await tick();
  expect(post.disabled).toBe(false);
  post.click();
  await tick();
  expect(JSON.parse(writes[0]!).map((item: { text: string }) => item.text)).toEqual(["新草稿", "旧草稿"]);
  view.dispose();
});

test("握手未认证时不上传内容，保留等待期间修改的文本并按原分类存稿", async () => {
  let finish!: (response: Response) => void;
  const handshake = new Promise<Response>((resolve) => { finish = resolve; });
  let postCount = 0;
  const { root, view, post, input, edit, writes } = mount(async () => undefined, async (url) => {
    if (url.endsWith("/oauth/assertion")) return Response.json({ assertion: "test" });
    if (url.endsWith("/api/auth/plugin")) return handshake;
    if (url.endsWith("/api/wishes")) postCount++;
    return Response.json({ wishes: [], projects: [] });
  });
  await tick();
  edit("原来的愿望");
  post.click();
  root.querySelector<HTMLButtonElement>('[data-cat="work"]')!.click();
  edit("新的愿望");
  expect(post.disabled).toBe(true);
  finish(Response.json({ authenticated: false }));
  await tick();
  expect(postCount).toBe(0);
  expect(input.value).toBe("新的愿望");
  expect(JSON.parse(writes[0]!)[0]).toMatchObject({ text: "原来的愿望", category: "life" });
  view.dispose();
});

test("无效本地数据不会作为空数组覆盖，公开缓存损坏仍可重新拉取", async () => {
  let reads = 0;
  const { view, post, edit, writes } = mount(async (key) => {
    if (key === STORE_KEY) return '[{"id":11,"text":"损坏的记录"}]';
    if (key === HOME_CACHE_KEY) return JSON.stringify({ cachedAt: Date.now(), wishes: "bad" });
  }, async () => {
    reads++;
    return Response.json({ wishes: [], projects: [] });
  });
  await tick();
  edit("新愿望");
  expect(post.disabled).toBe(true);
  expect(writes.length).toBe(0);
  expect(reads).toBe(1);
  view.dispose();
});
