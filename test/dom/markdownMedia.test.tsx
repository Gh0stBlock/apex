// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {Markdown,LocalFileContext,KnownFilesContext} from '../../src/renderer/src/components/Markdown'
import {CodeSessionContext} from '../../src/renderer/src/components/CodeActions'
import {knownFileIndex,knownMediaPaths} from '../../src/shared/knownFiles'

const mocks=vi.hoisted(()=>({prepare:vi.fn(),openCode:vi.fn(),reveal:vi.fn(async()=>{}),external:vi.fn(async()=>{})}))
vi.mock('../../src/renderer/src/store',()=>({openCode:mocks.openCode,api:{mediaPreview:mocks.prepare,reveal:mocks.reveal,openExternal:mocks.external},toast:vi.fn()}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
const image={url:`apex-media://local/${'a'.repeat(48)}`,kind:'image',name:'chart.png',size:200,width:2000,height:1233,mediaType:'image/png'}
let host:HTMLDivElement,root:Root
const render=(text:string)=>act(async()=>root.render(<LocalFileContext.Provider value="/work"><Markdown text={text}/></LocalFileContext.Provider>))
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('IntersectionObserver',undefined)
  mocks.prepare.mockReset().mockResolvedValue(image);mocks.reveal.mockClear();mocks.external.mockClear()
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true}})
  Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value:vi.fn(function(this:HTMLDialogElement){this.open=false;this.dispatchEvent(new Event('close'))})})
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal');Reflect.deleteProperty(HTMLDialogElement.prototype,'close');vi.restoreAllMocks();vi.unstubAllGlobals()})

it('automatically previews the screenshot-style code path next to its paragraph while keeping Finder access',async()=>{
  await render('The chart is ready:\n\n`~/Projects/acme/weekly-report/chart.png`\n\nThe curves show growth.')
  expect(host.querySelector('.md')?.getAttribute('data-jarvis')).toBe('never')
  expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('~/Projects/acme/weekly-report/chart.png')
  expect(host.querySelector('img')?.getAttribute('src')).toBe(image.url)
  const gallery=host.querySelector('.media-gallery')!
  expect(gallery.previousElementSibling?.textContent).toContain('~/Projects/acme/weekly-report/chart.png');expect(gallery.nextElementSibling?.textContent).toBe('The curves show growth.')
  await act(async()=>host.querySelector<HTMLButtonElement>('.media-preview-heading button')!.click())
  expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith('~/Projects/acme/weekly-report/chart.png')
})
it('previews bare capture names from the paths the agent actually used, as in the reported reply',async()=>{
  // Reported case: the reply lists names only; the real files were written outside the working folder.
  const known=knownFileIndex(knownMediaPaths([
    {id:'shot',kind:'tool',name:'Bash',input:{command:'node record.mjs --out /Users/me/docs-refresh/site/img/dashboard.png'},done:true},
    {id:'copy',kind:'tool',name:'Bash',input:{command:'cp shots/*.png site/img/'},result:'/Users/me/docs-refresh/site/img/settings-page.png\n/Users/me/docs-refresh/site/img/profile.png',done:true}
  ]))
  await act(async()=>root.render(<LocalFileContext.Provider value="/work"><KnownFilesContext.Provider value={known}><Markdown text={'**Captures** :\n- `dashboard.png` : DEMO.\n- `settings-page.png` : la bannière.\n- `profile.png` : les trois cartes.\n\nVoir aussi `README.md`.'}/></KnownFilesContext.Provider></LocalFileContext.Provider>))
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual(['/Users/me/docs-refresh/site/img/dashboard.png','/Users/me/docs-refresh/site/img/settings-page.png','/Users/me/docs-refresh/site/img/profile.png'])
  expect(host.querySelector('[data-local-file="/Users/me/docs-refresh/site/img/profile.png"]')).not.toBeNull()
  // Documents and code keep their existing behavior; only media names use conversation paths.
  expect(host.querySelector('[data-local-file$="README.md"]')).toBeNull()
  mocks.prepare.mockClear()
  // An explicitly named output folder still wins over earlier mentions.
  await act(async()=>root.render(<LocalFileContext.Provider value="/work"><KnownFilesContext.Provider value={known}><Markdown text={'Files in `/tmp/exports/`:\n\n- `profile.png`'}/></KnownFilesContext.Provider></LocalFileContext.Provider>))
  expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('/tmp/exports/profile.png')
})
it('resolves image basenames against the explicitly named output folder rather than the conversation working directory',async()=>{
  await render('Fichiers dans `~/Projects/acme/weekly-report/2026-10-21/` :\n\n- `UPDATE.md` : le texte pour l’équipe.\n- `launch-48h-one-chart.png` : les users et le volume.\n- `launch-48h.png` : la version détaillée.')
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual(['~/Projects/acme/weekly-report/2026-10-21/launch-48h-one-chart.png','~/Projects/acme/weekly-report/2026-10-21/launch-48h.png'])
  const previews=[...host.querySelectorAll<HTMLElement>('.media-preview')]
  expect(previews.map(node=>node.dataset.mediaTarget)).toEqual(mocks.prepare.mock.calls.map(([target])=>target))
  await act(async()=>previews[0].querySelector<HTMLButtonElement>('.media-preview-heading button')!.click())
  expect(mocks.reveal).toHaveBeenCalledWith('~/Projects/acme/weekly-report/2026-10-21/launch-48h-one-chart.png')
  expect(host.querySelector('[data-local-file="~/Projects/acme/weekly-report/2026-10-21/launch-48h-one-chart.png"]')).not.toBeNull()
})
it('uses a declared folder for relative image links as well as previews and respects absolute destinations',async()=>{
  await render('Files in `/tmp/reports`:\n\n[Chart](chart.png)\n\n![Other](/tmp/other.png)')
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual(['/tmp/reports/chart.png','/tmp/other.png'])
  const link=host.querySelector<HTMLButtonElement>('[data-local-file="/tmp/reports/chart.png"]')!
  await act(async()=>link.click());expect(mocks.reveal).toHaveBeenCalledWith('/tmp/reports/chart.png')
})
it('scopes directory hints to their list item and resets them for a new section or message',async()=>{
  await render('Files in `/tmp/root/`:\n\n- Files in `/tmp/first/`:\n  - `chart.png`\n- `other.png`\n\n## Another section\n\n`last.png`')
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual(['/tmp/first/chart.png','/tmp/root/other.png','/work/last.png'])
  mocks.prepare.mockClear();await render('`fresh.png`')
  expect(mocks.prepare).toHaveBeenCalledWith('/work/fresh.png')
})
it('does not infer a directory from fenced commands or ambiguous folder references',async()=>{
  await render('```sh\ncd /tmp/not-a-declaration/\n```\n\n`first.png`\n\nFiles in `/tmp/earlier/`:\n\n`earlier.png`\n\nFiles in `/tmp/a/` and `/tmp/b/`:\n\n`second.png`')
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual(['/work/first.png','/tmp/earlier/earlier.png','/work/second.png'])
})
it('does not treat a directory mentioned in ordinary discussion as an output-folder declaration',async()=>{
  await render('Ignore `/tmp/cache/` when reviewing the result.\n\n`chart.png`')
  expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('/work/chart.png')
})
it('supports explicit Markdown images, relative links and duplicate references without nested buttons',async()=>{
  await render('[![Chart](./chart.png)](https://example.com)\n\nAgain: `/work/./chart.png`')
  expect(host.querySelectorAll('.media-preview')).toHaveLength(1);expect(host.querySelector('button button')).toBeNull()
  expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('/work/./chart.png')
  await render('![Chart](./chart.png)')
  expect(host.querySelector('img')?.getAttribute('alt')).toBe('Chart')
})
it('renders a video with playback controls, metadata preloading and no autoplay',async()=>{
  mocks.prepare.mockResolvedValue({...image,kind:'video',name:'demo.mp4',mediaType:'video/mp4',width:undefined,height:undefined})
  await render('Demo: /tmp/demo.mp4')
  const video=host.querySelector('video')!
  expect(video.controls).toBe(true);expect(video.preload).toBe('metadata');expect(video.autoplay).toBe(false);expect(video.getAttribute('src')).toBe(image.url)
})
it('previews both videos from the natural two-versions folder announcement in the original reply',async()=>{
  const folder='~/Projects/acme/demo-slider/'
  mocks.prepare.mockImplementation(async(target:string)=>{
    if(!target.startsWith(folder))throw Error('Fichier ou dossier introuvable')
    return {...image,kind:'video',name:target.split('/').at(-1),mediaType:'video/mp4',width:undefined,height:undefined}
  })
  await render("J’ai refait la vidéo démo (dossier `acme/demo-slider/`).\n\nIl y a deux versions dans `~/Projects/acme/demo-slider/` :\n\n- **`demo-1000x.mp4`** : plafond à 50x.\n- **`demo-1000x-200x.mp4`** : plafond à 200x.")
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual([folder+'demo-1000x.mp4',folder+'demo-1000x-200x.mp4'])
  expect(host.querySelectorAll('video')).toHaveLength(2)
  expect(host.querySelector('.media-preview-fallback')).toBeNull()
})
it.each(['Deux rendus sont disponibles dans `/tmp/renders/` :','There are two versions in `/tmp/renders/`:','The clips are under `/tmp/renders/`.'])('accepts an explicit directory in a natural announcement: %s',async announcement=>{
  await render(announcement+'\n\n- `first.mp4`\n- `second.mp4`')
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual(['/tmp/renders/first.mp4','/tmp/renders/second.mp4'])
})
it('does not mistake words inside a directory name for an exclusion instruction',async()=>{
  await render('Il y a deux versions dans `/tmp/not-final/` :\n\n`clip.mp4`')
  expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('/tmp/not-final/clip.mp4')
})
it('rejects an ambiguous natural directory announcement and ignores excluded folders',async()=>{
  await render('Il y a deux versions dans `/tmp/a/` et `/tmp/b/` :\n\n`first.mp4`\n\nNe pas chercher les vidéos dans `/tmp/ignored/`.\n\n`second.mp4`')
  expect(mocks.prepare.mock.calls.map(([target])=>target)).toEqual(['/work/first.mp4','/work/second.mp4'])
})
it('reports a missing path accurately and exposes its resolved folder on hover',async()=>{
  mocks.prepare.mockRejectedValue(Error('Fichier ou dossier introuvable'))
  await render('`/work/missing.mp4`')
  expect(host.querySelector('[role="status"]')?.textContent).toContain('File not found at this path')
  expect(host.querySelector('.media-preview-heading [title]')?.getAttribute('title')).toBe('/work/missing.mp4')
})
it('does not request local media until its preview approaches the viewport',async()=>{
  let intersect!:IntersectionObserverCallback
  vi.stubGlobal('IntersectionObserver',class {constructor(callback:IntersectionObserverCallback){intersect=callback}observe(){}disconnect(){}})
  await render('`/tmp/chart.png`')
  expect(mocks.prepare).not.toHaveBeenCalled()
  await act(async()=>intersect([{isIntersecting:true} as IntersectionObserverEntry],{} as IntersectionObserver))
  expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('/tmp/chart.png');expect(host.querySelector('img')).not.toBeNull()
})
it('ignores fenced commands, bounds previews to eight and leaves external media as links',async()=>{
  await render('```sh\n/tmp/command.png\n```\n\n![Remote](https://example.com/remote.png)\n\n'+Array.from({length:10},(_,i)=>`/tmp/frame-${i}.png`).join('\n\n'))
  expect(host.querySelectorAll('.media-preview')).toHaveLength(8);expect(mocks.prepare).toHaveBeenCalledTimes(8)
  expect([...host.querySelectorAll('img')].every(img=>img.getAttribute('src')===image.url)).toBe(true)
  expect(host.querySelector('a[href="https://example.com/remote.png"]')).not.toBeNull()
})
it('opens and closes the image enlargement and shows an inline fallback for a missing file',async()=>{
  await render('![Chart](/work/chart.png)')
  await act(async()=>host.querySelector<HTMLButtonElement>('.media-preview-image')!.click())
  expect(document.querySelector<HTMLDialogElement>('dialog')?.open).toBe(true)
  await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="Close image"]')!.click())
  expect(document.querySelector('dialog')).toBeNull()
  mocks.prepare.mockRejectedValue(Error('Missing'))
  await render('`/work/missing.png`')
  expect(host.querySelector('[role=status]')?.textContent).toContain('Preview unavailable');expect(host.querySelector('.media-preview-heading button')).not.toBeNull()
})
it('closes natively through the cross, opts out of app drag hit regions and stops portal click bubbling',async()=>{
  const outer=vi.fn()
  await act(async()=>root.render(<div onClick={outer}><LocalFileContext.Provider value="/work"><Markdown text="![Chart](/work/chart.png)"/></LocalFileContext.Provider></div>))
  await act(async()=>host.querySelector<HTMLButtonElement>('.media-preview-image')!.click())
  const dialog=document.querySelector<HTMLDialogElement>('dialog')!
  expect(dialog.classList.contains('no-drag')).toBe(true)
  await act(async()=>dialog.querySelector<HTMLButtonElement>('[aria-label="Close image"]')!.click())
  expect(dialog.open).toBe(false);expect(document.querySelector('dialog')).toBeNull();expect(HTMLDialogElement.prototype.close).toHaveBeenCalledTimes(1)
  expect(outer).not.toHaveBeenCalled()
})
it('closes on Escape and true backdrop clicks, retains image clicks and restores focus',async()=>{
  await render('![Chart](/work/chart.png)')
  const button=host.querySelector<HTMLButtonElement>('.media-preview-image')!
  await act(async()=>button.click())
  await act(async()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})))
  expect(document.querySelector('dialog')).toBeNull();expect(document.activeElement).toBe(button)
  await act(async()=>button.click())
  const dialog=document.querySelector<HTMLDialogElement>('dialog')!
  vi.spyOn(dialog,'getBoundingClientRect').mockReturnValue({x:100,y:80,left:100,top:80,right:600,bottom:500,width:500,height:420,toJSON:()=>({})})
  await act(async()=>dialog.querySelector<HTMLImageElement>('img')!.click())
  expect(document.querySelector('dialog')).toBe(dialog)
  await act(async()=>{dialog.dispatchEvent(new MouseEvent('pointerdown',{clientX:20,clientY:20,bubbles:true}));dialog.dispatchEvent(new MouseEvent('click',{clientX:20,clientY:20,bubbles:true}))})
  expect(document.querySelector('dialog')).toBeNull();expect(document.activeElement).toBe(button)
})


it('opens a fenced snippet or project file at its cited line only when asked', async () => {
  const code = ['```ts', 'const greeting = "<hello>"', '```', '', '[handler](src/app.ts#L9)'].join('\n')
  await act(async () => root.render(<CodeSessionContext.Provider value="active">
    <LocalFileContext.Provider value="/work"><Markdown text={code}/></LocalFileContext.Provider></CodeSessionContext.Provider>))
  expect(mocks.openCode).not.toHaveBeenCalled()
  const buttons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Open in code panel"]')
  expect(buttons).toHaveLength(2)
  await act(async () => { buttons[0].click(); buttons[1].click() })
  expect(mocks.openCode.mock.calls).toEqual([
    ['active', {kind:'snippet', language:'ts', text:'const greeting = "<hello>"'}],
    ['active', {kind:'path', path:'src/app.ts', line:9}]
  ])
})
