export interface MenuBounds {left:number;right:number;top:number;bottom:number}
export function menuPosition(anchor:MenuBounds,size:{width:number;height:number},viewport:{width:number;height:number},direction:'up'|'down'='down',align:'left'|'right'='left',gap=6) {
  const margin=8,width=Math.max(1,Math.min(size.width,viewport.width-margin*2))
  const above=Math.max(0,anchor.top-margin-gap),below=Math.max(0,viewport.height-anchor.bottom-margin-gap)
  const up=direction==='up'?(size.height<=above || above>=below):!(size.height<=below || below>=above)
  const maxHeight=Math.max(1,Math.min(size.height,viewport.height-margin*2,up?above:below))
  const height=Math.min(size.height,maxHeight)
  return {width,maxHeight,left:Math.max(margin,Math.min(align==='right'?anchor.right-width:anchor.left,viewport.width-width-margin)),top:Math.max(margin,Math.min(up?anchor.top-gap-height:anchor.bottom+gap,viewport.height-height-margin))}
}
const normalize=(text:string)=>text.normalize('NFD').replace(/\p{Diacritic}/gu,'').trim().toLocaleLowerCase()
export function menuFocusIndex(labels:readonly string[],current:number,key:string,search=''):number {
  const length=labels.length;if(!length)return -1
  if(key==='ArrowDown')return (current+1)%length
  if(key==='ArrowUp')return ((current<0?length:current)-1+length)%length
  if(key==='Home')return 0
  if(key==='End')return length-1
  if(!search)return -1
  const query=normalize(search),start=search.length>1?Math.max(0,current):current+1
  for(let offset=0;offset<length;offset++){const index=(start+offset)%length;if(normalize(labels[index]).startsWith(query))return index}
  return -1
}
export class MenuSearch {
  private value=''
  private at=0
  type(key:string,now=Date.now()):string {
    const next=now-this.at>600?key:this.value+key
    this.at=now;this.value=[...next].every(character=>character===next[0])?key:next
    return this.value
  }
}
