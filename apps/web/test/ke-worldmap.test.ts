import { existsSync, readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openWorldmapPicker } from "../src/ke-worldmap";
import { EXTRA_MAP_GROUPS } from "../src/ke-worldmap-extra";

function readData<T>(file: string): T {
  return JSON.parse(readFileSync(new URL(`../public/ke/${file}`, import.meta.url), "utf8")) as T;
}

const worldmap = readData<{ layers: { points: { code: string; codes?: string[] }[] }[] }>("worldmap.json");
const mapNames = readData<{ names: Record<string, string> }>("mapnames.json").names;
const mapMobs = readData<{ maps: Record<string, unknown> }>("map-mobs.json").maps;
const onWorldmap = new Set(worldmap.layers.flatMap((l) => l.points.flatMap((p) => p.codes ?? [p.code])));
const extraCodes = EXTRA_MAP_GROUPS.flatMap((g) => g.codes);

// 有怪物数据但不适合挂机、故意不提供选择的地图。
const EXCLUDED = new Set([
  // 无限塔副本：需组队开启，逐层推进
  "1@tower", "2@tower", "3@tower", "4@tower", "5@tower", "6@tower",
  // PvP / 公会对抗场
  "guild_vs1", "guild_vs2", "guild_vs3", "guild_vs4", "guild_vs5", "pvp_n_1-5",
  // 新手教学图与木桩训练场
  "novice", "new_1-3", "int_land", "int_land01", "int_land02", "int_land03", "int_land04", "tra_fild",
  // prt_fild08 的分流副本，世界地图上已有 prt_fild08
  "prt_fild08a", "prt_fild08b", "prt_fild08c", "prt_fild08d",
]);

describe("世界地图选图的地图覆盖", () => {
  it("每张有怪物的地图都能选到，或在排除名单中", () => {
    const selectable = new Set([...onWorldmap, ...extraCodes]);
    const missing = Object.keys(mapMobs).filter((c) => !selectable.has(c) && !EXCLUDED.has(c));
    expect(missing).toEqual([]);
  });

  it("补充地图不重复、不与世界地图格子重叠，且都有名称", () => {
    expect(new Set(extraCodes).size).toBe(extraCodes.length);
    expect(extraCodes.filter((c) => onWorldmap.has(c))).toEqual([]);
    expect(extraCodes.filter((c) => !mapNames[c])).toEqual([]);
  });

  it("补充地图都有缩略图", () => {
    const missing = extraCodes.filter((c) => !existsSync(new URL(`../public/ke/worldmap/tiles/${c}.png`, import.meta.url)));
    expect(missing).toEqual([]);
  });

  it("幻影地图齐全", () => {
    expect(EXTRA_MAP_GROUPS[0]!.name).toBe("幻影地图");
    expect([...EXTRA_MAP_GROUPS[0]!.codes].sort()).toEqual([
      "ant_d02_i", "com_d02_i", "ein_d02_i", "gef_d01_i", "ice_d03_i", "iz_d04_i",
      "iz_d05_i", "pay_d03_i", "prt_mz03_i", "tur_d03_i", "tur_d04_i",
    ]);
  });
});

describe("世界地图选图浮层的补充地图页签", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function open(value: string, namesOk = true) {
    const dom = new JSDOM('<main id="app"><button id="t"></button></main>', { url: "http://localhost/" });
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/ke/worldmap.json") return new Response(JSON.stringify(worldmap));
      if (path === "/ke/mapnames.json" && namesOk) return new Response(JSON.stringify({ names: mapNames }));
      return new Response("not found", { status: 404 });
    }));
    const root = dom.window.document.querySelector<HTMLElement>("#app")!;
    const onSelect = vi.fn();
    openWorldmapPicker(root, { title: "选图", value, onSelect, trigger: root.querySelector<HTMLElement>("#t")! });
    await vi.waitFor(() => expect(root.querySelectorAll(".ke-wmap-tab").length).toBe(5));
    const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>(".ke-wmap-tab"));
    return { root, onSelect, tabs };
  }

  it("可从「幻影·特殊地图」页签选中 iz_d05_i", async () => {
    const { root, onSelect, tabs } = await open("");
    const tab = tabs.at(-1)!;
    expect(tab.textContent).toBe("幻影·特殊地图");
    tab.click();
    expect(tab.classList.contains("active")).toBe(true);
    const item = root.querySelector<HTMLButtonElement>('.ke-wmap-extra [data-code="iz_d05_i"]')!;
    expect(item.textContent).toContain("幻影海底洞穴");
    expect(item.textContent).toContain("iz_d05_i");
    expect(item.querySelector("img")!.getAttribute("src")).toBe("/ke/worldmap/tiles/iz_d05_i.png");
    item.click();
    expect(onSelect).toHaveBeenCalledWith("iz_d05_i");
    expect(root.querySelector(".ke-wmap-overlay")).toBeNull();
  });

  it("当前值是补充地图时直接打开该页签并高亮", async () => {
    const { root, tabs } = await open("iz_d05_i");
    expect(tabs.at(-1)!.classList.contains("active")).toBe(true);
    expect(root.querySelector('.ke-wmap-extra [data-code="iz_d05_i"]')!.classList.contains("active")).toBe(true);
    tabs[0]!.click();
    expect(root.querySelector(".ke-wmap-extra")).toBeNull();
    expect(root.querySelector('.ke-wmap-cell[data-code="prontera"]')).not.toBeNull();
  });

  it("名称表加载失败时仍可按代码选图", async () => {
    const { root, onSelect, tabs } = await open("", false);
    tabs.at(-1)!.click();
    const item = root.querySelector<HTMLButtonElement>('.ke-wmap-extra [data-code="iz_d05_i"]')!;
    expect(item.textContent).toBe("iz_d05_i");
    item.click();
    expect(onSelect).toHaveBeenCalledWith("iz_d05_i");
  });
});
