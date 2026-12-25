// Shared by the local service, tool discovery and dashboard. No browser I/O.
export const platforms = {
  gemini: { name:"Gemini", url:"https://gemini.google.com/app", usage:true },
  doubao: { name:"豆包", url:"https://www.doubao.com/chat/", usage:false },
} as const;
export type Platform = keyof typeof platforms;
export const providerIds=Object.keys(platforms) as Platform[];
