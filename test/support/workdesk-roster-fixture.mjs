import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const [, , source, mode, argument] = process.argv
if (mode === 'serve') process.chdir(argument)
const { openDesk } = await import(pathToFileURL(join(source, 'store.mjs')).href)
const { createDeskMcpHandler } = await import(pathToFileURL(join(source, 'mcp.mjs')).href)
const owner = { id:'owner', role:'owner' }
const sources = [
  { id:-95401, miniapp_id:95401, kind:'personal', title:'Remote fixture', description:'Synthetic task',
    project:'Workdesk', status:'open', for_agents:true, created_at:1 },
  { id:-95402, miniapp_id:95402, kind:'personal', title:'Local fixture', description:'Synthetic task',
    project:'Workdesk', status:'open', for_agents:true, created_at:2 },
]
const store = openDesk('desk-roster.sqlite')
const handler = createDeskMcpHandler(store, {
  publicUrl:'https://workdesk.invalid', miniAppIdeas:{tasks:async()=>sources},
  principal:header=>{
    if (header==='Bearer fixture-master') return { id:'fixture-master', role:'coordinator' }
    return header==='Bearer fixture-board' ? { id:'board', role:'board' } : null
  },
  readObject:request=>request.json(), onError:error=>{throw error},
})
async function rpc(call, role = 'board') {
  const response = await handler(new Request('https://workdesk.invalid/mcp', {
    method:'POST', headers:{accept:'application/json, text/event-stream', authorization:'Bearer fixture-'+role},
    body:JSON.stringify(call),
  }))
  return response.status===202 ? null : response.json()
}
async function tool(name,args,role) {
  const reply = await rpc({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},role)
  assert(!reply.error && !reply.result.isError,JSON.stringify(reply))
  return reply.result.structuredContent
}
if (mode==='seed') {
  store.syncTaskKeys(sources)
  const claimed = []
  for (const [index,item] of sources.entries()) {
    const {queue_task_id:id} = store.decideMiniAppTask(owner,item,'dispatch',
      {target:'board',route:'board',automatic:true,revision:0},[])
    claimed.push(await tool('claim_task',{task_id:id,executor:index===0 ? 'Remote master' : 'Local master',
      ...(index===0 && {device:'server-1'}),include_key:true}))
  }
  console.log(JSON.stringify(claimed))
} else if (mode==='readback') {
  const tasks=(await tool('list_board_tasks',{include_key:true})).tasks
  const seen=store.ownerView(sources).tasks.map(task=>({ key:task.key, board:task.board }))
  const view=store.executionDevices({executors:[]})
  const db=new DatabaseSync('desk-roster.sqlite',{readOnly:true})
  const activity=db.prepare('SELECT device_id, observed_at, workers FROM board_worker_snapshots ORDER BY device_id')
    .all().map(row=>({...row,workers:JSON.parse(row.workers)}))
  db.close()
  console.log(JSON.stringify({tasks,seen,view,activity}))
} else if (mode==='name') {
  const first=(await tool('list_board_tasks',{include_key:true})).tasks.find(task=>task.executor==='Remote master')
  const result=await tool('assign_executor',{task_id:first.id,assignment_id:first.assignment_id,revision:first.revision,
    executor:first.executor,workers:[argument]},'master')
  console.log(JSON.stringify(result))
} else {
  for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
    const call=JSON.parse(line)
    const reply=await rpc(call)
    if (call.params?.name==='board_heartbeat') appendFileSync('stand-heartbeats.jsonl',JSON.stringify({
      arguments:call.params.arguments, result:reply?.result?.structuredContent,
    })+'\n')
    if (reply) process.stdout.write(JSON.stringify(reply)+'\n')
  }
}
store.close()
