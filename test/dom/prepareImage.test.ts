// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest'
import {prepareImage} from '../../src/renderer/src/prepareImage'

const photo=(size:number,name='IMG_5871.JPG',type='image/jpeg')=>{
  const file=new File([new Uint8Array(8)],name,{type})
  Object.defineProperty(file,'size',{value:size})
  return file
}

function decoder(width:number,height:number,{failDecode=false,encoded=600_000}={}) {
  const resizes:{width:number;height:number}[]=[],qualities:number[]=[]
  vi.stubGlobal('createImageBitmap',vi.fn(async(_source:unknown,options?:ImageBitmapOptions)=>{
    if(failDecode)throw new Error('decode failed')
    if(options?.resizeWidth)resizes.push({width:options.resizeWidth,height:options.resizeHeight!})
    return {width:options?.resizeWidth ?? width,height:options?.resizeHeight ?? height,close:vi.fn()}
  }))
  vi.stubGlobal('OffscreenCanvas',class {
    constructor(readonly width:number,readonly height:number) {}
    getContext() {return {drawImage:vi.fn()}}
    async convertToBlob(options:{type:string;quality?:number}) {
      qualities.push(options.quality ?? 1)
      const blob=new Blob([new Uint8Array([1,2,3])],{type:options.type})
      Object.defineProperty(blob,'size',{value:qualities.length===1?encoded:encoded/4})
      return blob
    }
  })
  return {resizes,qualities}
}

afterEach(()=>{vi.unstubAllGlobals()})

it('downsizes a 24-megapixel iPhone photo to 2000 px so Codex, Gemini and Claude all accept it',async()=>{
  const {resizes}=decoder(5712,4284)
  const image=await prepareImage(photo(2_600_000))
  expect(resizes).toEqual([{width:2000,height:1500}])
  expect(image.mediaType).toBe('image/jpeg')
  expect(image.base64).toBe('AQID')
  expect(image.url).toBe('data:image/jpeg;base64,AQID')
})

it('lowers JPEG quality until a downsized photo fits 2.5 MB',async()=>{
  const {qualities}=decoder(8064,6048,{encoded:3_000_000})
  await prepareImage(photo(9_000_000))
  expect(qualities.map(q=>Math.round(q*100))).toEqual([82,67])
})

it('sends a small image unchanged, without re-encoding',async()=>{
  const {resizes,qualities}=decoder(1200,800)
  const image=await prepareImage(photo(3,'shot.png','image/png'))
  expect(resizes).toEqual([]);expect(qualities).toEqual([])
  expect(image.mediaType).toBe('image/png')
})

it('falls back to the original bytes when decoding is unavailable, and still refuses an original over 5 MB',async()=>{
  decoder(0,0,{failDecode:true})
  await expect(prepareImage(photo(3))).resolves.toMatchObject({mediaType:'image/jpeg'})
  await expect(prepareImage(photo(6*1024*1024))).rejects.toThrow('Image too large')
  vi.unstubAllGlobals()
  // Cold start in an environment with no canvas APIs at all.
  await expect(prepareImage(photo(3))).resolves.toMatchObject({mediaType:'image/jpeg'})
  await expect(prepareImage(photo(6*1024*1024))).rejects.toThrow('Image too large')
})
