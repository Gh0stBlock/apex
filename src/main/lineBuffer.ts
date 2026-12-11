/** Split decoded stream chunks into lines without repeatedly scanning an unfinished line. */
export class LineBuffer {
  private fragments:string[]=[]

  push(chunk:string,onLine:(line:string)=>void):void {
    let start=0,end:number
    while((end=chunk.indexOf('\n',start))!==-1) {
      if(end>start)this.fragments.push(chunk.slice(start,end))
      const line=this.fragments.join('')
      this.fragments=[]
      start=end+1
      onLine(line)
    }
    if(start<chunk.length)this.fragments.push(chunk.slice(start))
  }

  /** Return any unterminated final line and reset the buffer. */
  finish():string {
    const line=this.fragments.join('')
    this.fragments=[]
    return line
  }
}
