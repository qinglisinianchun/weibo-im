import catalog from "./weibo-emotions.json";

// WebIM's /webim/emotions.json, in the order of the group tabs and icons in the picker.
const origin = "https://face.t.sinajs.cn";
const standardDirectory = "/t4/appstyle/expression/ext/normal/";
export const weiboEmotionGroups = Object.entries(catalog).map(([name, entries]) => ({
  name,
  emotions: entries.map(([label, path]) => ({
    label,
    url: origin + (path.startsWith("/") ? path : standardDirectory + path),
  })),
}));

const urlsByName = new Map<string, string>();
for (const group of weiboEmotionGroups) {
  for (const { label, url } of group.emotions) {
    // WebIM resolves a token to its first entry when the same phrase appears in two groups.
    if (!urlsByName.has(label)) urlsByName.set(label, url);
  }
}
export const weiboEmotionNames = [...urlsByName.keys()];

export function getWeiboEmotionUrl(name: string): string | undefined {
  return urlsByName.get(name);
}

const iconUrls = new Set(urlsByName.values());

export function isWeiboEmotionUrl(url: string): boolean {
  return iconUrls.has(url);
}
