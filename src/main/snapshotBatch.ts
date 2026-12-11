/** Sidebar badges ask for every visible conversation in one IPC call. A failed read is null for that id only. */
export const MAX_SNAPSHOT_BATCH=200

export async function snapshotsById<T>(ids:unknown,read:(id:string)=>Promise<T>):Promise<[string,T|null][]> {
  if(!Array.isArray(ids) || ids.length>MAX_SNAPSHOT_BATCH || ids.some(id=>typeof id!=='string' || !id || id.length>256))throw Error('Conversations invalides')
  const unique=[...new Set(ids as string[])]
  const values=await Promise.all(unique.map(id=>read(id).catch(()=>null)))
  return unique.map((id,index)=>[id,values[index]])
}
