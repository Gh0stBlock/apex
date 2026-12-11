export const EXP_KEY=`xpl_${'1'.repeat(40)}`
export const EXP_OTHER=`xpl_${'2'.repeat(40)}`
export const EXP_MODEL='glm-5.3-uncensored'
export function experientialCatalog() {
  const entry=(id:string,efforts:string[])=>({model:{slug:id,display_name:id==='glm-5.3-uncensored'?'GLM 5.3 Uncensored':'GLM Flash Uncensored',status:'active',context_window:1048576,max_input_tokens:917504,input_modalities:['text'],output_modalities:['text'],supported_params:{tools:true}},providers:[{id:'route',status:'active',routable:true,available_to_org:true,capabilities:{supports_tools:true,supports_streaming:true,supported_reasoning_efforts:efforts,reasoning_default_effort:'high'}}],default_provider_ids:['route']})
  return {models:[entry(EXP_MODEL,['low','high']),entry('glm-5.3-flash-uncensored',['low','high','max'])],promotions:[{free:true,display_only:false,listed_slugs:[EXP_MODEL],free_only_via_suffix:true}],total:2}
}
export const experientialGrants=()=>({data:[{id:EXP_MODEL},{id:'glm-5.3-flash-uncensored'}]})
