import {describe,expect,it} from 'vitest'
import {attentionText,clip,doneText,errorText,firstSentence,fundingDetail,fundingText,isDecision,isDone,isError} from '../src/main/notificationText'

describe('Notification text',()=>{
  it('says a turn ended with the first sentence of its reply, without Markdown',()=>{
    expect(doneText('La clé **APNs** est créée et [Apple](https://apple.com) accepte les envois. Il reste une action.')).toBe('Terminé : La clé APNs est créée et Apple accepte les envois.')
    expect(doneText('## Résultat\n\n- `npm test` passe : 38 tests')).toBe('Terminé : Résultat npm test passe : 38 tests')
    expect(doneText('```ts\nconst a = 1\n```')).toBe('Terminé')
    expect(doneText(undefined)).toBe('Terminé')
    expect(firstSentence('Version 0.5.66 prête. Ensuite')).toBe('Version 0.5.66 prête.')
  })
  it('says a decision is awaited when the reply asks for one, first or last',()=>{
    expect(doneText('[ATTENTION] Merge **now** or on Monday? Both work.')).toBe('Décision attendue : Merge now or on Monday?')
    expect(doneText('The PR is ready.\n\n[ATTENTION] Merge it?')).toBe('Décision attendue : Merge it?')
    expect(doneText('The PR is ready.\n\n[ATTENTION]')).toBe('Décision attendue : The PR is ready.')
    expect(doneText('[ATTENTION]')).toBe('Décision attendue')
    expect(doneText('Added the [ATTENTION] tag to the prompt.')).toBe('Terminé : Added the [ATTENTION] tag to the prompt.')
  })
  it('recognizes its own texts, and nothing that only looks like them',()=>{
    for(const [is,text] of [[isDone,doneText('ok')],[isDone,doneText()],[isError,errorText('x')],[isError,errorText()],[isDecision,doneText('[ATTENTION] x')]] as const)expect(is(text)).toBe(true)
    expect([isDone('Terminée'),isError('Erreurs : 3'),isDone(errorText('Terminé : x')),isDecision('Décision')]).toEqual([false,false,false,false])
  })
  it('never exceeds 100 characters and cuts at a word',()=>{
    const long=doneText('Le correctif touche '+'plusieurs fichiers '.repeat(20)+'du module.')
    expect(long.length).toBeLessThanOrEqual(100)
    expect(long.endsWith('…')).toBe(true)
    expect(long).not.toMatch(/ …$/)
    expect(clip('court',100)).toBe('court')
  })
  it('names a question, a plan or an approval, never a command\'s arguments',()=>{
    expect(attentionText('AskUserQuestion',{questions:[{question:'Quelle option pour la PR ?',header:'PR',options:[]}]})).toBe('Question : Quelle option pour la PR ?')
    expect(attentionText('AskUserQuestion',{})).toBe('Question')
    expect(attentionText('ExitPlanMode',{plan:'x'})).toBe('Plan à valider')
    expect(attentionText('Bash',{command:'git push https://token@github.com/x'})).toBe('Accord demandé : commande git')
    expect(attentionText('Bash',{command:'TOKEN=abc curl x'})).toBe('Accord demandé : commande')
    expect(attentionText('Edit',{file_path:'/a'})).toBe('Accord demandé : modification de fichiers')
    expect(attentionText('CodexPatch',{path:'/a'})).toBe('Accord demandé : modification de fichiers')
    expect(attentionText('mcp__relais_browser__browser_click',{})).toBe('Accord demandé : outil relais_browser')
  })
  it('describes a funding transfer and an error in one line',()=>{
    expect(fundingText({amount:'5',asset:'USDC',network:'Arbitrum'})).toBe('Transfert à autoriser : 5 USDC · Arbitrum')
    expect(errorText('nombre maximal de tours atteint')).toBe('Erreur : nombre maximal de tours atteint')
    expect(errorText()).toBe('Erreur')
    expect(errorText('a‮b—c\nd')).toBe('Erreur : a b-c d')
  })
  it('shows an extra token contract in its approval',()=>{
    const base={context:'Account\nChat',purpose:'Test',to:'0x02',maxFee:'0.01 ETH'}
    expect(fundingDetail({...base,asset:'USDC'})).toBe('Account\nChat\n\nObjectif : Test\nWallet destinataire : 0x02\nFrais maximum : 0.01 ETH\n\nAutorisation pour ce seul prélèvement. Les fonds de test inutilisés doivent revenir au wallet partagé.')
    const token=fundingDetail({...base,asset:'TKN' as any,tokenContract:'0x0000000000000000000000000000000000000001'})
    expect(token).toContain('\nContrat du jeton TKN : 0x0000000000000000000000000000000000000001\nWallet destinataire : 0x02\n')
  })
})
