import type { SVGProps } from 'react'

type P = SVGProps<SVGSVGElement>
const base = (p: P): P => ({ width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', ...p })

export const IconPlus = (p: P) => <svg {...base(p)}><path d="M8 3v10M3 8h10" /></svg>
export const IconGrip = (p: P) => <svg {...base(p)} fill="currentColor" stroke="none" aria-hidden="true">{[4, 8, 12].flatMap(y => [5.5, 10.5].map(x => <circle key={`${x}-${y}`} cx={x} cy={y} r="1" />))}</svg>
export const IconSearch = (p: P) => <svg {...base(p)}><circle cx="7" cy="7" r="4.25" /><path d="M10.2 10.2 13.5 13.5" /></svg>
export const IconPin = (p: P) => <svg {...base(p)}><path d="M6 2.5h4l-.6 4 2.1 2H4.5l2.1-2-.6-4ZM8 8.5v5" /></svg>
export const IconClock = (p: P) => <svg {...base(p)}><circle cx="8" cy="8" r="5.5" /><path d="M8 4.5V8l2.5 1.5" /></svg>
export const IconRepeat = (p: P) => <svg {...base(p)}><path d="M3 7.5V7a2.5 2.5 0 0 1 2.5-2.5H13M11 2.5l2 2-2 2M13 8.5V9a2.5 2.5 0 0 1-2.5 2.5H3M5 13.5l-2-2 2-2" /></svg>
export const IconArchive = (p: P) => <svg {...base(p)}><rect x="2.5" y="3" width="11" height="3" rx="0.8" /><path d="M3.5 6v6.2c0 .5.4.8.8.8h7.4c.5 0 .8-.3.8-.8V6M6.5 8.5h3" /></svg>
export const IconDots = (p: P) => <svg {...base(p)} fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.2" /><circle cx="8" cy="8" r="1.2" /><circle cx="12.5" cy="8" r="1.2" /></svg>
export const IconChevron = (p: P) => <svg {...base(p)}><path d="m6 4 4 4-4 4" /></svg>
export const IconChevronDown = (p: P) => <svg {...base(p)}><path d="m4.5 6.5 3.5 3.5 3.5-3.5" /></svg>
export const IconArrowUp = (p: P) => <svg {...base(p)} strokeWidth={1.8}><path d="M8 13V3.5M3.8 7.5 8 3.3l4.2 4.2" /></svg>
export const IconStop = (p: P) => <svg {...base(p)} fill="currentColor" stroke="none"><rect x="4" y="4" width="8" height="8" rx="1.5" /></svg>
export const IconGauge = (p: P) => <svg {...base(p)}><path d="M3 12a6 6 0 1 1 10 0M8 2v2M3.8 4.2l1.4 1.4M12.2 4.2l-1.4 1.4M8 9l2-2" /><circle cx="8" cy="9" r="1" /></svg>
export const IconShield = (p: P) => <svg {...base(p)}><path d="m8 2 5 2v4c0 3-5 6-5 6s-5-3-5-6V4l5-2Z" /></svg>
export const IconShieldOff = (p: P) => <svg {...base(p)}><path d="m5 3 3-1 5 2v4c0 .8-.4 1.7-.9 2.4M9.7 12.8 8 14s-5-3-5-6V5M2 2l12 12" /></svg>
export const IconFolder = (p: P) => <svg {...base(p)}><path d="M2.5 4.5c0-.6.4-1 1-1h3l1.3 1.5h4.7c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-9c-.6 0-1-.4-1-1v-7.5Z" /></svg>
export const IconFolderOpen = (p: P) => <svg {...base(p)}><path d="M2.5 6V4.5c0-.6.4-1 1-1h3l1.3 1.5h4.7c.6 0 1 .4 1 1v1M2 7h12l-1.5 5.5h-10L2 7Z" /></svg>
export const IconSort = (p: P) => <svg {...base(p)}><path d="M5 13V3m-2 2 2-2 2 2M11 3v10m-2-2 2 2 2-2" /></svg>
export const IconUsers = (p: P) => <svg {...base(p)}><circle cx="6" cy="5.5" r="2.3" /><path d="M2 13c.4-2.2 2-3.4 4-3.4s3.6 1.2 4 3.4M10.5 3.4a2.2 2.2 0 0 1 0 4.3M12 9.9c1.1.4 1.8 1.4 2 3.1" /></svg>
export const IconCheck = (p: P) => <svg {...base(p)}><path d="m3.5 8.5 3 3 6-7" /></svg>
export const IconX = (p: P) => <svg {...base(p)}><path d="m4 4 8 8M12 4l-8 8" /></svg>
export const IconCopy = (p: P) => <svg {...base(p)}><rect x="5.5" y="5.5" width="8" height="8" rx="1.2" /><path d="M10.5 5.5V3.7c0-.6-.5-1.2-1.2-1.2H3.7c-.7 0-1.2.6-1.2 1.2v5.6c0 .7.5 1.2 1.2 1.2h1.8" /></svg>
export const IconImage = (p: P) => <svg {...base(p)}><rect x="2.5" y="3" width="11" height="10" rx="1.2" /><circle cx="6" cy="6.5" r="1.1" /><path d="m3 12 3.5-3.5 2.5 2.5 1.5-1.5L13 12" /></svg>
export const IconDownload = (p: P) => <svg {...base(p)}><path d="M8 2v8m-3-3 3 3 3-3M3 11v2.5h10V11" /></svg>
export const IconExternal = (p: P) => <svg {...base(p)}><path d="M9 2.5h4.5V7m-6 1.5 6-6M7 3H3v10h10V9" /></svg>
export const IconDesign = (p: P) => <svg {...base(p)}><rect x="2.5" y="2.5" width="11" height="11" rx="1.5" /><path d="M2.5 6h11M7 6v7.5" /></svg>
export const IconMotion = (p: P) => <svg {...base(p)}><path d="M2 11c4 0 3-6 7-6h5M2 7h2M2 4h4M11 2l3 3-3 3" /></svg>
export const IconPlay = (p: P) => <svg {...base(p)}><path d="M5.5 3.5v9l7-4.5-7-4.5Z" fill="currentColor" /></svg>
export const IconGlobe = (p: P) => <svg {...base(p)}><circle cx="8" cy="8" r="5.5" /><ellipse cx="8" cy="8" rx="2.5" ry="5.5" /><path d="M2.5 8h11" /></svg>
export const IconWallet = (p: P) => <svg {...base(p)}><rect x="2" y="4" width="12" height="9" rx="2" /><path d="M3 4V3a1 1 0 0 1 1-1h7v2m3 3h-4v3h4" /></svg>
export const IconPen = (p: P) => <svg {...base(p)}><path d="m3 10 7-7a1.8 1.8 0 0 1 2.5 2.5l-7 7-3 1 0.5-3.5ZM8.5 4.5 11 7" /></svg>
export const IconChart = (p: P) => <svg {...base(p)}><path d="M3 2.5v11h10M6 10V7M9 10V4M12 10V6" /></svg>
export const IconSlides = (p: P) => <svg {...base(p)}><rect x="2" y="2.5" width="12" height="8" rx="1" /><path d="M8 10.5v3M5 14l3-1 3 1M5 5h6M5 8h4" /></svg>
export const IconBrand = (p: P) => <svg {...base(p)}><path d="m8 2 6 5-2.5 6h-7L2 7 8 2ZM5.5 10 8 5.5 10.5 10M6.5 8.5h3" /></svg>
export const IconDocument = (p: P) => <svg {...base(p)}><path d="M9.5 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9.5 2ZM9 2v4h4M5.5 8.5h5M5.5 11h3.5" /></svg>
export const IconGift = (p: P) => <svg {...base(p)}><rect x="2.5" y="6" width="11" height="3" rx="0.75" /><path d="M3.5 9v4.5h9V9M8 6v7.5M8 6C6.6 6 4.75 5.6 4.75 4.25 4.75 3.3 5.5 2.75 6.25 2.75 7.4 2.75 8 4.5 8 6ZM8 6c1.4 0 3.25-.4 3.25-1.75 0-.95-.75-1.5-1.5-1.5C8.6 2.75 8 4.5 8 6Z" /></svg>
export const IconChat = (p: P) => <svg {...base(p)}><path d="M13.4 7.8A5.2 5.2 0 0 1 5.6 12.3L2.6 13.2l1.1-2.8A5.2 5.2 0 1 1 13.4 7.8Z" /></svg>
export const IconSliders = (p: P) => <svg {...base(p)}><path d="M3 4.5h10M3 8h10M3 11.5h10" /><circle cx="6" cy="4.5" r="1.3" fill="var(--bg, currentColor)" /><circle cx="10.5" cy="8" r="1.3" fill="var(--bg, currentColor)" /><circle cx="7" cy="11.5" r="1.3" fill="var(--bg, currentColor)" /></svg>
export const IconSparkle = (p: P) => <svg {...base(p)}><path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6 8 2.2Z" /></svg>
export const IconKey = (p: P) => <svg {...base(p)}><circle cx="5.5" cy="8.5" r="3" /><path d="M8.5 8.5H14M11.8 8.5v2.3M13.8 8.5v1.8" /></svg>
export const IconEye = (p: P) => <svg {...base(p)}><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4S1.8 8 1.8 8Z" /><circle cx="8" cy="8" r="1.7" /></svg>
export const IconEyeOff = (p: P) => <svg {...base(p)}><path d="M2.5 2.5 13.5 13.5M6.7 4.2A6.5 6.5 0 0 1 8 4c3.9 0 6.2 4 6.2 4a10.4 10.4 0 0 1-2.2 2.6M9.3 11.8A6.5 6.5 0 0 1 8 12c-3.9 0-6.2-4-6.2-4a10.6 10.6 0 0 1 2.7-3" /></svg>
