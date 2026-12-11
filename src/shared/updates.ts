export interface UpdateManifest {version:string; sha256:string; notes:string[]}
export const UPDATE_PHASES=['consent','package','checksum','signature','restart'] as const
export type UpdatePhase=typeof UPDATE_PHASES[number]
export const UPDATE_PHASE_LABELS:Record<UpdatePhase,[string,string]>={consent:['Confirmation','Confirmation'],package:['Permissions du paquet','Package permissions'],checksum:['Empreinte du paquet','Package checksum'],signature:['Signature et version','Signature and version'],restart:['Redémarrage','Restarting']}
/** `channel:false` means no local update source exists (a private archive installed elsewhere). */
export interface UpdateView {currentVersion:string; availableVersion?:string; notes:string[]; canInstall:boolean; installing:boolean; phase?:UpdatePhase; error?:string; channel?:boolean}
const VERSION=/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
export function newerVersion(candidate:string,current:string):boolean {
  if(!VERSION.test(candidate) || !VERSION.test(current)) return false
  const a=candidate.split('.').map(Number),b=current.split('.').map(Number)
  for(let index=0;index<3;index++) if(a[index]!==b[index]) return a[index]>b[index]
  return false
}
export function updateManifest(value:unknown):UpdateManifest {
  const manifest=value as Partial<UpdateManifest> | null
  if(!manifest || typeof manifest.version!=='string' || !VERSION.test(manifest.version) || typeof manifest.sha256!=='string' || !/^[a-f0-9]{64}$/.test(manifest.sha256) || !Array.isArray(manifest.notes) || manifest.notes.length>12 || manifest.notes.some(note=>typeof note!=='string' || note.length>300 || /[\u0000-\u001f\u007f]/.test(note))) throw new Error('Métadonnées de mise à jour invalides.')
  return {version:manifest.version,sha256:manifest.sha256,notes:manifest.notes}
}
