let metricsRefreshMs=Number(localStorage.getItem('metricsRefreshMs'));if(![5000,10000,15000,30000].includes(metricsRefreshMs))metricsRefreshMs=5000;const $=id=>document.getElementById(id);const isLoopbackHost=host=>['127.0.0.1','localhost','::1','[::1]'].includes(host);let privateServicePorts=new Set();function privateServiceUrl(value){try{const url=new URL(value,location.href);if(isLoopbackHost(location.hostname)&&!isLoopbackHost(url.hostname))return value;if(!isLoopbackHost(url.hostname)||!privateServicePorts.has(url.port))return value;url.hostname=location.hostname;return url.href}catch{return value}}function rewritePrivateServiceLinks(root=document){for(const link of root.querySelectorAll('a[href]')){const href=privateServiceUrl(link.href);if(href!==link.href)link.href=href}}// This runs at parse time and again whenever an owner session appears, which on
// a cold sign-in meant two identical requests for one port list. The in-flight
// promise and a short freshness window keep it to one.
let portsLoadedAt=0,portsLoading=null;
async function loadPrivateServicePorts(){
  if(portsLoading)return portsLoading;
  if(Date.now()-portsLoadedAt<30000)return;
  portsLoading=(async()=>{try{const response=await window.tsFetch('/api/private-service-ports',{cache:'no-store'});if(!response.ok)throw Error();const data=await response.json();if(Array.isArray(data.ports))privateServicePorts=new Set(data.ports.map(port=>String(port)));rewritePrivateServiceLinks();portsLoadedAt=Date.now()}catch{}finally{portsLoading=null}})();
  return portsLoading;
}
loadPrivateServicePorts();const fmtBytes=n=>{if(n==null||!Number.isFinite(n))return'—';const u=['B','KiB','MiB','GiB','TiB'];let i=0;while(n>=1024&&i<u.length-1){n/=1024;i++}return`${n.toFixed(i?1:0)} ${u[i]}`};const pct=n=>n==null?'—':`${Math.round(n)}%`;const bar=(id,n)=>{const el=$(id);if(el)el.style.width=`${Math.max(0,Math.min(100,n||0))}%`};const fmtRate=n=>{if(n==null)return'Sampling…';const kbps=n*8/1000;return kbps>=1000?`${(kbps/1000).toFixed(1)} Mbps`:`${kbps.toFixed(kbps<10?1:0)} Kbps`};function duration(s){if(!Number.isFinite(s))return'—';const d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return d?`${d}d ${h}h`:h?`${h}h ${m}m`:`${m}m`}
function paintStorageDevices(devices,empty='No physical drives detected'){const list=$('storage-devices');if(!list)return;list.replaceChildren();if(!devices.length){const note=document.createElement('p');note.className='panel-note';note.textContent=empty;list.append(note);return}for(const device of devices){const row=document.createElement('div');row.className='storage-device';const name=document.createElement('span');name.textContent=`${device.name} · ${device.kind}`;const detail=document.createElement('strong');detail.textContent=[device.model,fmtBytes(device.size)].filter(Boolean).join(' · ');row.append(name,detail);list.append(row)}}
function renderGpuEngines(engines,unavailable='GPU engine counters unavailable'){const list=$('gpu-engine-list');if(!list)return;list.replaceChildren();const rows=Object.entries(engines||{}).sort((a,b)=>b[1]-a[1]);if(!rows.length){const note=document.createElement('p');note.className='panel-note';note.textContent=unavailable;list.append(note);$('gpu-detail-caption').textContent='Unavailable';return}$('gpu-detail-caption').textContent='Busiest engine determines GPU percentage';for(const [name,value]of rows){const row=document.createElement('div');row.className='gpu-engine-row';const label=document.createElement('span');label.textContent=name;label.title=name;const track=document.createElement('div');track.className='bar';const fill=document.createElement('span');fill.style.width=`${Math.max(0,Math.min(100,value))}%`;track.append(fill);const detail=document.createElement('strong');detail.textContent=`${Math.round(value)}%`;row.append(label,track,detail);list.append(row)}}
function fanSummary(fans){return (fans||[]).map(f=>f.percent==null?`${f.label} ${f.rpm} RPM`:`${f.label} ${f.percent}%`).join(' · ')}
function fanDetail(fans){return (fans||[]).map(f=>f.cap_rpm?`${f.label} ${f.rpm}/${f.cap_rpm} RPM`:`${f.label} ${f.rpm} RPM (no rated ceiling)`).join(' · ')}
function paintFans(fans){const available=fans?.available&&Array.isArray(fans.fans)&&fans.fans.length;const value=$('fans-value'),note=$('fans-note'),machine=$('machine-fans'),wrap=$('fans-bar-wrap');if(!value||!note)return;if(!available){value.textContent='N/A';note.textContent=fans?.reason||'No fan sensor';if(machine)machine.textContent='N/A';bar('fans-bar',0);if(wrap)wrap.classList.add('muted');return}const peak=fans.max_rpm??Math.max(...fans.fans.map(f=>f.rpm));const percent=fans.percent;value.textContent=percent==null?`${peak} RPM`:`${percent}%`;note.textContent=percent==null?(fanDetail(fans.fans)||fans.measurement||'Fan tachometer'):`${peak} RPM · ${fanSummary(fans.fans)}`;note.title=fanDetail(fans.fans);bar('fans-bar',percent??0);if(wrap)wrap.classList.toggle('muted',percent==null);if(machine)machine.textContent=fans.count===1?(percent==null?`${fans.fans[0].label}: ${fans.fans[0].rpm} RPM`:`${fans.fans[0].label}: ${fans.fans[0].percent}% · ${fans.fans[0].rpm} RPM`):`${fans.count} fans · ${percent==null?`peak ${peak} RPM`:`peak ${percent}%`}`}
function paint(m){if(!m.supported){$('settings-data-state').textContent='Unavailable';$('data-state').textContent=m.reason;$('connection-label').textContent='Host unavailable';document.querySelector('.sidebar-foot .status-dot').classList.add('error');$('updated').textContent='System metrics unavailable';for(const id of ['cpu-value','memory-value','storage-value','swap-value','fans-value'])$(id).textContent='N/A';for(const id of ['cpu-note','memory-note','storage-note','swap-note'])$(id).textContent='Linux host data unavailable';for(const id of ['net-rate','net-down','net-up'])$(id).textContent='—';$('net-note').textContent='Linux host data unavailable';for(const id of ['machine-cpu','machine-gpu','machine-os','machine-kernel','machine-cores','machine-swap','machine-uptime','machine-power','machine-fans','system-ram','system-swap','system-swap-total','system-zram','download','upload',])$(id).textContent='Unavailable';$('gpu-note').textContent=m.reason;$('power-note').textContent=m.reason;$('fans-note').textContent=m.reason;paintStorageDevices([],'Linux storage data unavailable');return}const cpu=m.cpu||{},mem=m.memory||{},disk=m.storage||{},swap=m.swap||{},zram=m.zram||{},net=m.network||{},sys=m.system||{};$('connection-label').textContent='Connected';document.querySelector('.sidebar-foot .status-dot').classList.remove('error');$('updated').textContent=`Updated ${new Date(m.sampled_at*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})}`;$('data-state').textContent='Live data from this Linux host';$('settings-data-state').textContent='Connected';$('cpu-value').textContent=pct(cpu.usage_percent);$('cpu-note').textContent=cpu.usage_percent==null?'Sampling CPU usage':[cpu.logical_cores&&`${cpu.logical_cores} threads`,cpu.frequency_mhz&&`${(cpu.frequency_mhz/1000).toFixed(1)} GHz`,cpu.temperature_c!=null&&`${cpu.temperature_c}°C`].filter(Boolean).join(' · ');bar('cpu-bar',cpu.usage_percent);$('memory-value').textContent=pct(mem.percent);$('memory-note').textContent=`${fmtBytes(mem.used)} / ${fmtBytes(mem.total)}`;$('system-ram').textContent=`${fmtBytes(mem.used)} / ${fmtBytes(mem.total)} used · ${fmtBytes(mem.available)} available`;bar('memory-bar',mem.percent);$('storage-value').textContent=pct(disk.percent);$('storage-note').textContent=`${fmtBytes(disk.used)} / ${fmtBytes(disk.total)} used`;paintStorageDevices(m.storage_devices||[]);bar('storage-bar',disk.percent);$('swap-value').textContent=swap.total?pct(swap.percent):'N/A';$('swap-note').textContent=swap.total?`${fmtBytes(swap.used)} / ${fmtBytes(swap.total)} · disk ${fmtBytes(swap.disk_used)} · ZRAM ${fmtBytes(zram.swap_used)}`:'No active swap configured';bar('swap-bar',swap.percent);$('machine-cpu').textContent=cpu.model||'Unavailable';$('machine-os').textContent=sys.os||'Unavailable';$('machine-kernel').textContent=sys.kernel||'Unavailable';$('machine-cores').textContent=cpu.physical_cores?`${cpu.physical_cores} physical / ${cpu.logical_cores} logical`:`${cpu.logical_cores??'Unavailable'} logical`;$('machine-swap').textContent=swap.total?`${fmtBytes(swap.used)} / ${fmtBytes(swap.total)}`:'No active swap';$('system-swap-total').textContent=swap.total?`${fmtBytes(swap.used)} / ${fmtBytes(swap.total)} · ${pct(swap.percent)} used`:'No active swap configured';$('system-swap').textContent=swap.disk_total?`${fmtBytes(swap.disk_used)} / ${fmtBytes(swap.disk_total)} used`:'No disk swap configured';$('system-zram').textContent=zram.total?`${fmtBytes(zram.total)} configured · ${fmtBytes(zram.swap_used)} / ${fmtBytes(zram.swap_total)} used as swap · ${fmtBytes(zram.compressed)} compressed · ${fmtBytes(zram.physical_used)} RAM`:'No active ZRAM device';$('machine-uptime').textContent=duration(sys.uptime_seconds);$('download').textContent=fmtRate(net.download_bytes_per_second);$('upload').textContent=fmtRate(net.upload_bytes_per_second);const downRate=net.download_bytes_per_second??0,upRate=net.upload_bytes_per_second??0,interfaces=(net.interfaces||[]);$('net-rate').textContent=fmtRate(upRate+downRate);$('net-note').textContent=interfaces.length?`${interfaces.length} active interface${interfaces.length===1?'':'s'}`:'No active interface';$('net-down').textContent=`↓ ${fmtRate(downRate)}`;$('net-up').textContent=`↑ ${fmtRate(upRate)}`;$('network-total').textContent=`${(net.interfaces||[]).length} active interface${(net.interfaces||[]).length===1?'':'s'} · total received ${fmtBytes((net.interfaces||[]).reduce((a,x)=>a+x.received_total,0))} · sent ${fmtBytes((net.interfaces||[]).reduce((a,x)=>a+x.sent_total,0))}`;if(m.gpu?.available){$('gpu-value').textContent=m.gpu.usage_percent==null?'N/A':pct(m.gpu.usage_percent);$('machine-gpu').textContent=m.gpu.model||'GPU';const details=m.gpu.engines?['Busiest engine',m.gpu.rc6_percent!=null&&`idle ${Math.round(m.gpu.rc6_percent)}% RC6`,m.gpu.frequency_mhz!=null&&`${m.gpu.frequency_mhz} MHz`].filter(Boolean):[m.gpu.memory_total!=null&&`VRAM ${fmtBytes(m.gpu.memory_used??0)} / ${fmtBytes(m.gpu.memory_total)}`,m.gpu.temperature_c!=null&&`${m.gpu.temperature_c}°C`].filter(Boolean);$('gpu-note').textContent=details.join(' · ')||m.gpu.measurement||'GPU telemetry';bar('gpu-bar',m.gpu.usage_percent);$('gpu-bar-wrap').classList.toggle('muted',m.gpu.usage_percent==null);renderGpuEngines(m.gpu.engines,m.gpu.measurement||'Per-engine counters are unavailable')}else{$('gpu-value').textContent='N/A';$('machine-gpu').textContent='N/A';$('gpu-note').textContent=m.gpu?.reason||'Telemetry unavailable';bar('gpu-bar',0);$('gpu-bar-wrap').classList.add('muted');renderGpuEngines({},m.gpu?.reason||'Telemetry unavailable')}if(m.power?.available){$('power-value').textContent=`${m.power.watts} W`;$('power-note').textContent=m.power.measurement||'CPU package power';$('machine-power').textContent=`${m.power.watts} W`}else{$('power-value').textContent='N/A';$('power-note').textContent=m.power?.reason||'turbostat unavailable';$('machine-power').textContent='N/A'}paintFans(m.fans)}
const currentView=()=>location.hash.startsWith('#/')?location.hash.slice(2):'home';
const metricsView=()=>['home','network'].includes(currentView());
const operationsFor=()=>({services:['services','processes'],apps:['apps'],permissions:['firewall'],settings:['apps']}[currentView()]||[]);
const vpnView=()=>['network','settings'].includes(currentView());
let timer=null,opsTimer=null,vpnTimer=null,telemetryAuthenticated=false;
let failures=0,metricsBusy=false;
async function refresh(){
  if(document.hidden||!telemetryAuthenticated||!metricsView()||metricsBusy)return;
  metricsBusy=true;
  try{const r=await window.tsFetch('/api/metrics',{cache:'no-store'});if(!r.ok)throw Error();paint(await r.json());failures=0;}
  catch{if(++failures>1){$('connection-label').textContent='Connection lost';document.querySelector('.sidebar-foot .status-dot').classList.add('error');$('data-state').textContent='System data is temporarily unavailable.';}}
  finally{metricsBusy=false;}
}
const theme=$('theme');const saved=localStorage.getItem('theme');if(saved==='light')document.documentElement.dataset.theme='light';function syncTheme(){const light=document.documentElement.dataset.theme==='light';theme.setAttribute('aria-label',`Switch to ${light?'dark':'light'} theme`);theme.querySelector('.toggle-track').style.justifyContent=light?'flex-start':'flex-end'}syncTheme();theme.addEventListener('click',()=>{document.documentElement.dataset.theme=document.documentElement.dataset.theme==='light'?'dark':'light';localStorage.setItem('theme',document.documentElement.dataset.theme);syncTheme()});function filterCurrentPage(){const page=document.querySelector('[data-view]:not([hidden])'),q=$('search').value.trim().toLowerCase();if(!page)return;const items=[...page.querySelectorAll('.metric-card,.app-card,.home-actions a,.service-row,#process-list tr:not(.empty-row),.storage-device')];for(const item of items){const matches=!q||item.textContent.toLowerCase().includes(q),inactiveService=item.classList.contains('service-row')&&item.dataset.active==='inactive'&&item.dataset.state!=='failed';item.hidden=!matches||(inactiveService&&!q&&!showInactiveServices)}let empty=page.querySelector('[data-search-empty]');if(q&&items.length&&!items.some(item=>!item.hidden)){if(!empty){empty=document.createElement('p');empty.dataset.searchEmpty='';empty.className='panel-note search-empty';empty.setAttribute('role','status');page.append(empty)}empty.textContent='No matches on this page.';empty.hidden=false}else if(empty)empty.hidden=true}$('search').addEventListener('input',filterCurrentPage);document.addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();$('search').focus()}});
const brandImage=document.querySelector('.brand img');brandImage.addEventListener('error',()=>{brandImage.hidden=true;brandImage.removeAttribute('src');brandImage.closest('picture')?.remove()},{once:true});
let allProcesses=[];let showInactiveServices=false;let processSort={key:'cpu_percent',direction:-1};function renderServices(data){const list=$('service-list'),toggle=$('toggle-inactive-services');list.replaceChildren();if(!data.available){$('service-total').textContent='Unavailable';toggle.hidden=true;const note=document.createElement('p');note.className='panel-note';note.textContent=data.reason||'Service status unavailable';list.append(note);return}const services=data.services||[],running=services.filter(x=>x.active==='active'&&x.state==='running').length,exited=services.filter(x=>x.active==='active'&&x.state==='exited').length,inactive=services.filter(x=>x.active==='inactive').length,failed=services.filter(x=>x.state==='failed').length;const counts=[`${running} running`,`${exited} exited`,`${inactive} inactive`];if(failed)counts.push(`${failed} failed`);$('service-total').textContent=counts.join(' · ');toggle.hidden=inactive===0;toggle.setAttribute('aria-pressed',String(showInactiveServices));toggle.textContent=`${showInactiveServices?'Hide':'Show'} inactive (${inactive})`;if(!services.length){const note=document.createElement('p');note.className='panel-note';note.textContent='No system services found';list.append(note);return}for(const service of services){const row=document.createElement('div');row.className='service-row';row.dataset.search=`${service.name} ${service.description}`.toLowerCase();row.dataset.active=service.active;row.dataset.state=service.state;const name=document.createElement('span');name.className='service-name';name.textContent=service.name.replace(/\.service$/,'');name.title=service.description;const state=document.createElement('span');state.className=`service-state ${service.active==='active'&&service.state==='running'?'running':service.state==='failed'?'failed':''}`;const dot=document.createElement('i');dot.setAttribute('aria-hidden','true');const label=document.createElement('span');label.textContent=`${service.active} · ${service.state}`;state.append(dot,label);row.append(name,state);list.append(row)}filterOperationalRows()}function renderProcesses(){const body=$('process-list');body.replaceChildren();const rows=[...allProcesses].sort((a,b)=>{const x=a[processSort.key],y=b[processSort.key];if(x==null)return 1;if(y==null)return -1;return (typeof x==='string'?x.localeCompare(y):x-y)*processSort.direction});for(const item of rows){const tr=document.createElement('tr');tr.dataset.search=`${item.name} ${item.pid} ${item.owner}`.toLowerCase();const values=[['Process',item.name],['PID',item.pid],['Owner',item.owner],['CPU',item.cpu_percent==null?'Sampling…':`${item.cpu_percent.toFixed(1)}%`],['Memory',fmtBytes(item.memory_bytes)]];for(const [label,value]of values){const td=document.createElement('td');td.dataset.label=label;td.textContent=String(value);tr.append(td)}body.append(tr)}if(!rows.length){const tr=document.createElement('tr');tr.className='empty-row';const td=document.createElement('td');td.colSpan=5;td.textContent='No process data available';tr.append(td);body.append(tr)}filterOperationalRows();for(const button of document.querySelectorAll('[data-sort]'))button.setAttribute('aria-sort',button.dataset.sort===processSort.key?(processSort.direction===1?'ascending':'descending'):'none')}
function renderVpn(data){const wireguard=data.wireguard||data;const tailscale=data.tailscale||{state:'Unavailable'};$('settings-vpn-state').textContent=wireguard.state||'Unavailable';$('settings-tailnet-state').textContent=tailscale.state||'Unavailable';$('tailscale-status').textContent=tailscale.state||'Unavailable';$('wireguard-listener').textContent=Number.isInteger(wireguard.listen_port)?`${wireguard.listen_port}/UDP`:'Not detected';const badge=$('vpn-status'),dot=document.createElement('i');dot.setAttribute('aria-hidden','true');badge.replaceChildren(dot,document.createTextNode(wireguard.state||'Unavailable'));badge.className=`badge${wireguard.connected?'':' pending'}`}
let vpnBusy=false;async function refreshVpn(){if(document.hidden||!telemetryAuthenticated||!vpnView()||vpnBusy)return;vpnBusy=true;try{const r=await window.tsFetch('/api/vpn',{cache:'no-store'});if(!r.ok)throw Error();renderVpn(await r.json())}catch{renderVpn({available:false,connected:false})}finally{vpnBusy=false}}
let editableApps=[],editingAppName=null;
function renderAppManager(data){const list=$('app-registry-list');list.replaceChildren();$('app-registry-status').textContent=data.available?`${data.total} application${data.total===1?'':'s'}`:'Unavailable';if(!data.available){const note=document.createElement('p');note.className='panel-note';note.textContent=data.reason||'Registry unavailable';list.append(note);return}editableApps=(data.apps||[]).map(app=>({...app}));if(!editableApps.length){const note=document.createElement('p');note.className='panel-note';note.textContent='No applications added yet.';list.append(note);return}for(const [index,app]of editableApps.entries()){const row=document.createElement('div');row.className='app-registry-row';const detail=document.createElement('div');detail.className='app-registry-detail';const name=document.createElement('strong');name.textContent=app.name;const url=document.createElement('span');url.textContent=privateServiceUrl(app.url);detail.append(name,url);const actions=document.createElement('div');actions.className='app-registry-actions';const edit=document.createElement('button');edit.type='button';edit.className='app-manage';edit.dataset.editApp=String(index);edit.textContent='Edit';const remove=document.createElement('button');remove.type='button';remove.className='app-manage';remove.dataset.removeApp=String(index);remove.textContent='Remove';actions.append(edit,remove);row.append(detail,actions);list.append(row)}}
// Icons are the only images the shell fetches from the host, and every Apps
// refresh used to download every one of them again: the card list is rebuilt on
// each 15 s poll, so five apps meant five images per poll, or about three
// megabytes an hour on a phone. A blob URL is kept per app name instead and
// reused for the next card, and the fetch itself is remembered for as long as
// the icon route caches it so a rebuild never hits the network at all.
const appIconUrls = new Map();
const appIconLoads = new Map();
let appIconGeneration = 0, appIconController = new AbortController();
const APP_ICON_TTL = 300000;
function clearAppIcons() {
  appIconGeneration++; appIconController.abort(); appIconController = new AbortController();
  for (const url of appIconUrls.values()) URL.revokeObjectURL(url);
  appIconUrls.clear();
  appIconLoads.clear();
}
async function loadAppIcon(icon, name) {
  const known = appIconUrls.get(name);
  if (known) { icon.src = known; return; }
  const generation = appIconGeneration;
  try {
    let loading = appIconLoads.get(name);
    if (!loading) {
      loading = (async () => {
        const response = await window.tsFetch('/api/apps/icon?name=' + encodeURIComponent(name), { signal: appIconController.signal });
        if (!response.ok || !response.body) return null;
        const reader = response.body.getReader(), parts = []; let size = 0;
        while (true) {
          const part = await reader.read(); if (part.done) break;
          size += part.value.length;
          if (size > 131072) { await reader.cancel(); return null; }
          parts.push(part.value);
        }
        return new Blob(parts, { type: response.headers.get('Content-Type') || 'image/gif' });
      })();
      appIconLoads.set(name, loading);
    }
    const blob = await loading;
    if (appIconLoads.get(name) === loading) appIconLoads.delete(name);
    if (blob && generation === appIconGeneration) {
      const remembered = appIconUrls.get(name);
      if (remembered) { icon.src = remembered; return; }
      const url = URL.createObjectURL(blob);
      appIconUrls.set(name, url);
      // An icon is only kept while the server would still answer the same
      // bytes; after that the next card asks again instead of showing a stale
      // logo forever. A revoke is skipped when a newer render already replaced
      // the entry, so an in-flight image never loses its blob.
      setTimeout(() => {
        if (appIconUrls.get(name) === url) { URL.revokeObjectURL(url); appIconUrls.delete(name); }
      }, APP_ICON_TTL);
      if (generation === appIconGeneration && icon.isConnected) icon.src = url;
    }
  } catch { icon.remove(); }
}
async function launchHarness(link) {
  const popup = window.open('about:blank', '_blank');
  if (popup) popup.opener = null;
  try {
    if (!popup) throw Error('Allow a new tab, then retry opening DeepSeek Harness.');
    const response = await window.tsFetch('/api/apps/launch?name=DeepSeek%20Harness&format=json');
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'Private login link unavailable. Retry shortly.');
    const target = new URL(data.url);
    if (!['http:', 'https:'].includes(target.protocol) || target.hostname !== location.hostname || target.username || target.password) throw Error('Private login link is invalid. Retry shortly.');
    popup.location.replace(target.href);
  } catch (error) {
    popup?.close();
    const status = document.createElement('span'); status.className = 'panel-note'; status.setAttribute('role', 'status'); status.textContent = error.message;
    link.parentElement?.querySelector('[role="status"]')?.remove(); link.parentElement?.append(status);
  }
}
function renderApps(data){const grid=$('apps-list'),empty=$('apps-empty');grid.replaceChildren();$('settings-apps-state').textContent=data.available?`${data.total} configured`:'Unavailable';renderAppManager(data);if(!data.available){clearAppIcons();empty.hidden=false;empty.querySelector('strong').textContent='Applications unavailable';empty.querySelector('p').textContent=data.reason||'Application configuration could not be loaded.';grid.hidden=true;return}if(!data.apps.length){empty.hidden=false;empty.querySelector('strong').textContent='No applications configured';empty.querySelector('p').textContent='Add launch links in Settings to show them here.';grid.hidden=true;return}empty.hidden=true;grid.hidden=false;for(const app of data.apps){const card=document.createElement('article');card.className='app-card';card.dataset.metric='application';const head=document.createElement('div');head.className='app-card-head';const mark=document.createElement('span');mark.className='app-mark';mark.setAttribute('aria-hidden','true');mark.textContent=app.name.trim().charAt(0).toUpperCase();const icon=document.createElement('img');icon.className='app-icon';icon.alt='';icon.loading='lazy';loadAppIcon(icon,app.name);mark.append(icon);const title=document.createElement('div');title.className='app-card-title';const name=document.createElement('strong');name.textContent=app.name;const category=document.createElement('span');category.textContent=app.category;title.append(name,category);head.append(mark,title);const description=document.createElement('p');description.className='app-description';description.textContent=app.description||'Open application';const foot=document.createElement('div');foot.className='app-card-foot';const state=document.createElement('span');state.className=`app-state ${app.status}`;const dot=document.createElement('i');dot.setAttribute('aria-hidden','true');state.append(dot,document.createTextNode(app.status==='available'?'Available':app.status==='unavailable'?'Unavailable':app.status==='authentication_required'?'Authentication required':app.status==='setup_required'?'Owner setup required':'Not monitored'));const actions=document.createElement('div');actions.className='app-actions';if(app.management_url){const manage=document.createElement('a');manage.className='app-manage';manage.href=privateServiceUrl(app.management_url);manage.dataset.appShortcut='true';manage.target='_blank';manage.rel='noopener noreferrer';manage.textContent='Manage';manage.setAttribute('aria-label',`Manage ${app.name}`);actions.append(manage)}const link=document.createElement('a');link.className='app-open';link.dataset.appShortcut='true';link.href=privateServiceUrl(app.url);if(app.name==='DeepSeek Harness')link.addEventListener('click',event=>{event.preventDefault();launchHarness(link);});link.target='_blank';link.rel='noopener noreferrer';link.textContent='Open';link.setAttribute('aria-label',`Open ${app.name}`);actions.append(link);if(app.unit){const unit=document.createElement('span');unit.className='app-unit';unit.textContent=app.service_state||'unknown';unit.title=app.unit;foot.prepend(unit);
    const run=document.createElement('div');run.className='app-service-controls';
    for(const action of ['start','stop','restart']){
      const control=document.createElement('button');control.type='button';control.className='quiet-button app-service-button';
      control.dataset.appService=app.name;control.dataset.appAction=action;
      control.textContent=`${action[0].toUpperCase()}${action.slice(1)}`;
      control.setAttribute('aria-label',`${control.textContent} ${app.name}`);
      control.disabled=action==='start'?app.service_state==='active':action==='stop'?app.service_state!=='active':false;
      run.append(control);
    }
    card.append(run);}else{
      // No unit resolved: say so instead of leaving the card silent about a
      // control the owner might expect.
      const note=document.createElement('p');note.className='app-no-service';note.textContent='No systemd unit is attached, so there is nothing to start or stop.';
      card.append(note);}
    foot.append(state,actions);card.append(head,description,foot);grid.append(card)}rewritePrivateServiceLinks(grid);window.applyApplicationLinkTargets?.(grid);filterCurrentPage()}
$('apps-list').addEventListener('click',event=>{const button=event.target.closest('[data-app-service]');if(!button)return;appService(button.dataset.appService,button.dataset.appAction,button)});
async function saveAppChange(change){const status=$('app-form-status'),save=$('app-save');status.textContent='Saving…';save.disabled=true;try{const response=await window.tsFetch('/api/apps',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(change)});const data=await response.json();if(!response.ok)throw Error(data.error||'Could not save application.');renderApps(data);status.textContent='Saved.';return true}catch(error){status.textContent=error.message||'Could not save application.';return false}finally{save.disabled=false}}
function resetAppForm(){const form=$('app-form');form.reset();form.elements.category.value='Application';form.elements.health_url.placeholder='http://127.0.0.1:4096/health';$('app-clear-health-wrap').hidden=true;editingAppName=null;$('app-save').textContent='Add application';$('app-cancel').hidden=true;$('app-form-status').textContent=''}
$('app-form').addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget,item={name:form.elements.name.value.trim(),category:form.elements.category.value.trim(),url:form.elements.url.value.trim(),description:form.elements.description.value.trim(),management_url:form.elements.management_url.value.trim()||null,service:form.elements.service.value.trim()};const health=form.elements.health_url.value.trim();if(health)item.health_url=health;else if(!editingAppName||form.elements.clear_health.checked)item.health_url=null;const saved=await saveAppChange({action:editingAppName?'update':'add',name:editingAppName||item.name,app:item});if(saved){resetAppForm();$('app-form-status').textContent='Saved.'}});
$('app-cancel').addEventListener('click',resetAppForm);
$('app-registry-list').addEventListener('click',async event=>{const edit=event.target.closest('[data-edit-app]'),remove=event.target.closest('[data-remove-app]');if(edit){const app=editableApps[Number(edit.dataset.editApp)];if(!app)return;const form=$('app-form');editingAppName=app.name;for(const key of ['name','category','url','description','management_url','service'])form.elements[key].value=app[key]||'';form.elements.health_url.value='';form.elements.health_url.placeholder='Enter a new check or keep the current one';form.elements.clear_health.checked=false;$('app-clear-health-wrap').hidden=false;$('app-save').textContent='Save changes';$('app-cancel').hidden=false;$('app-form-status').textContent=`Editing ${app.name}.`;form.elements.name.focus();return}if(remove){const app=editableApps[Number(remove.dataset.removeApp)];if(!app)return;const removed=await saveAppChange({action:'delete',name:app.name});if(removed&&editingAppName===app.name)resetAppForm()}});
function renderFirewall(data){
  const badge=$('firewall-badge'),list=$('firewall-rules');
  if(!badge||!list)return;
  const dot=document.createElement('i');dot.setAttribute('aria-hidden','true');
  if(!data.available){
    badge.replaceChildren(dot,document.createTextNode('Unavailable'));
    badge.className='badge pending';
    $('firewall-state').textContent='Not readable';
    $('firewall-boot').textContent=data.enabled==null?'Unknown':data.enabled?'Yes':'No';
    $('firewall-updated').textContent='Firewall could not be read';
    list.replaceChildren();
    const note=document.createElement('p');note.className='panel-note';note.textContent=data.reason||'The firewall is not readable from the dashboard account.';
    list.append(note);return;
  }
  const active=!!data.active;
  badge.replaceChildren(dot,document.createTextNode(active?'Active':'Inactive'));
  badge.className=`badge${active?'':' pending'}`;
  $('firewall-state').textContent=active?'Active':'Inactive';
  $('firewall-boot').textContent=data.enabled_at_boot==null?'Unknown':data.enabled_at_boot?'Yes':'No';
  $('firewall-incoming').textContent=active?(data.default_incoming||'—'):'—';
  $('firewall-outgoing').textContent=active?(data.default_outgoing||'—'):'—';
  $('firewall-routed').textContent=active?(data.default_routed||'—'):'—';
  $('firewall-logging').textContent=data.logging||'—';
  $('firewall-count').textContent=active?String(data.rule_count??0):'—';
  $('firewall-updated').textContent=`Updated ${new Date(data.sampled_at*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})}`;
  list.replaceChildren();
  if(!active){const note=document.createElement('p');note.className='panel-note';note.textContent='The firewall is installed but not active, so no rules are enforced.';list.append(note);return}
  if(!(data.rules||[]).length){const note=document.createElement('p');note.className='panel-note';note.textContent='No explicit rules; only the default policies above apply.';list.append(note);return}
  for(const rule of data.rules){
    const row=document.createElement('div');row.className='firewall-rule';
    const target=document.createElement('strong');target.textContent=rule.to||'—';
    const action=document.createElement('span');action.className='firewall-action';action.textContent=rule.action||'—';
    const from=document.createElement('span');from.className='firewall-from';from.textContent=rule.from||'Anywhere';
    row.append(target,action,from);
    if(rule.comment){const comment=document.createElement('span');comment.className='firewall-comment';comment.textContent=rule.comment;row.append(comment)}
    list.append(row);
  }
}
async function appService(app,action,button){
  const card=button.closest('.app-card');
  const status=card?.querySelector('[role="status"]')||null;
  const label=`${action[0].toUpperCase()}${action.slice(1)}`;
  button.disabled=true;
  try{
    const response=await window.tsFetch('/api/apps/service',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:app,action})});
    const data=await response.json();
    if(!response.ok)throw Error(data.error||`Could not ${action} ${app}`);
    if(status)status.textContent=`${data.unit}: ${data.state}`;
    await refreshOperations();
  }catch(error){if(status)status.textContent=error.message||`Could not ${action} ${app}`}
  finally{button.disabled=false}
}
let operationsBusy=false;
async function refreshOperations(){
  const view=currentView(),requested=operationsFor();
  if(document.hidden||!telemetryAuthenticated||!requested.length||operationsBusy)return;
  operationsBusy=true;
  try{
    const responses=await Promise.allSettled(requested.map(key=>window.tsFetch('/api/'+key,{cache:'no-store'}).then(response=>{if(!response.ok)throw Error();return response.json();})));
    for(const [index,key] of requested.entries()){
      const response=responses[index],data=response.status==='fulfilled'?response.value:{available:false,reason:'Service data unavailable.'};
      if(key==='services')renderServices(data);
      if(key==='processes'){
        allProcesses=data.available?(data.processes||[]):[];
        $('process-total').textContent=data.available?(data.total<=1000?`All ${data.total}`:`Top ${data.processes?.length||0} of ${data.total}`)+' · sort by CPU':'Unavailable';renderProcesses();
      }
      if(key==='apps')renderApps(data);
      if(key==='firewall')renderFirewall(data);
    }
  }finally{operationsBusy=false;if(currentView()!==view)refreshOperations();}
}
rewritePrivateServiceLinks(document);
for(const button of document.querySelectorAll('[data-sort]'))button.addEventListener('click',()=>{const key=button.dataset.sort;processSort=processSort.key===key?{key,direction:-processSort.direction}:{key,direction:key==='name'||key==='owner'?1:-1};renderProcesses()});$('process-sort').addEventListener('change',e=>{processSort={key:e.target.value,direction:e.target.value==='name'||e.target.value==='owner'?1:-1};renderProcesses()});const globalSearch=$('search');function filterOperationalRows(){const q=globalSearch.value.trim().toLowerCase();document.querySelectorAll('.service-row').forEach(row=>{const matches=!q||row.dataset.search.includes(q);row.hidden=!matches||(!q&&!showInactiveServices&&row.dataset.active==='inactive'&&row.dataset.state!=='failed')});document.querySelectorAll('.process-table tbody tr:not(.empty-row)').forEach(row=>row.hidden=!!q&&!row.dataset.search.includes(q));const visible=[...document.querySelectorAll('#process-list tr:not(.empty-row)')].some(row=>!row.hidden);let empty=$('process-empty');if(!visible&&q){if(!empty){empty=document.createElement('tr');empty.id='process-empty';empty.className='empty-row';const td=document.createElement('td');td.colSpan=5;empty.append(td);$('process-list').append(empty)}empty.firstChild.textContent='No matching processes';empty.hidden=false}else if(empty)empty.remove();filterCurrentPage()}globalSearch.addEventListener('input',filterOperationalRows);$('toggle-inactive-services').addEventListener('click',()=>{showInactiveServices=!showInactiveServices;filterOperationalRows();const button=$('toggle-inactive-services');button.setAttribute('aria-pressed',String(showInactiveServices));button.textContent=`${showInactiveServices?'Hide':'Show'} inactive (${document.querySelectorAll('.service-row[data-active=\"inactive\"]').length})`});
// A route change, a sign-in and a returned tab all fire in the same turn, and
// each used to start its own identical fetch — three requests where one would
// do, paid for in 4G bytes. The scheduling work is coalesced per turn instead:
// a real later navigation still fetches immediately, and only requests that
// would have been duplicates in the same tick disappear.
let scheduleQueued=false;
function scheduleTelemetry(){
  clearInterval(timer);clearInterval(opsTimer);clearInterval(vpnTimer);
  timer=opsTimer=vpnTimer=null;
  if(document.hidden||!telemetryAuthenticated)return;
  if(scheduleQueued)return;
  scheduleQueued=true;
  queueMicrotask(()=>{
    scheduleQueued=false;
    if(document.hidden||!telemetryAuthenticated)return;
    refresh();refreshOperations();refreshVpn();
    if(metricsView())timer=setInterval(refresh,metricsRefreshMs);
    if(operationsFor().length)opsTimer=setInterval(refreshOperations,15000);
    if(vpnView())vpnTimer=setInterval(refreshVpn,15000);
  });
}
window.addEventListener('ts-route',scheduleTelemetry);
document.addEventListener('visibilitychange',scheduleTelemetry);
window.addEventListener('metrics-refresh-change',event=>{if([5000,10000,15000,30000].includes(event.detail)){metricsRefreshMs=event.detail;scheduleTelemetry();}});
window.tsSessionReady.then(session=>{telemetryAuthenticated=!!session;scheduleTelemetry();}).catch(()=>{});
// ---- NAS over the LAN -----------------------------------------------------
// The switch is owner-controlled and the address is only published while it is
// on. Sign-in is never bypassed: the LAN listener forwards to the same gate, so
// a phone on the network still has to authenticate.
let lanBusy=false,lanError='';
async function refreshLan(){
  const toggle=$('nas-lan-toggle'),out=$('nas-lan-address'),badge=$('nas-badge');
  if(!toggle||!out)return;
  try{
    const data=await (await window.tsFetch('/api/nas/lan',{cache:'no-store'})).json();
    toggle.disabled=!data.available;
    toggle.setAttribute('aria-pressed',String(!!data.enabled));
    toggle.textContent=data.enabled?'LAN sharing on':'Share on LAN';
    toggle.title=data.available?(data.enabled?'Stop accepting LAN connections':'Accept connections from this network'):(data.reason||'No private LAN address');
    if(lanError){return;}
    if(data.enabled&&data.url){out.hidden=false;out.textContent=data.url;}
    else{out.hidden=true;out.textContent='';}
    if(badge)badge.textContent=data.enabled?'Private · sign-in required on LAN':'Private · owner only';
  }catch{
    toggle.disabled=true;out.hidden=true;
  }
}
async function setLan(enabled){
  if(lanBusy)return;lanBusy=true;lanError='';
  const toggle=$('nas-lan-toggle'),out=$('nas-lan-address');
  toggle.disabled=true;
  try{
    const response=await window.tsFetch('/api/nas/lan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw Error(data.error||'LAN sharing could not be changed.');
    if(data.enabled&&data.url){out.hidden=false;out.textContent=data.url;}
    else{out.hidden=true;out.textContent='';}
    toggle.setAttribute('aria-pressed',String(!!data.enabled));
    toggle.textContent=data.enabled?'LAN sharing on':'Share on LAN';
    if($('nas-badge'))$('nas-badge').textContent=data.enabled?'Private · sign-in required on LAN':'Private · owner only';
  }catch(error){
    // The refusal is the answer: show it in place of the address and leave it
    // there, rather than letting the next status refresh wipe the reason.
    lanError=error.message;
    out.hidden=false;out.textContent=error.message;
  }finally{lanBusy=false;toggle.disabled=false;refreshLan();}
}
if($('nas-lan-toggle'))$('nas-lan-toggle').addEventListener('click',()=>setLan($('nas-lan-toggle').getAttribute('aria-pressed')!=='true'));
window.addEventListener('ts-route',()=>{if(currentView()==='files')refreshLan();});
window.addEventListener('ts-owner-session',event=>{if(event.detail&&currentView()==='files')refreshLan();});
window.addEventListener('ts-owner-session',event=>{telemetryAuthenticated=!!event.detail;scheduleTelemetry();if(event.detail){$('connection-label').textContent='Connected';$('settings-data-state').textContent='Connected';loadPrivateServicePorts();}else{resetAppForm();privateServicePorts.clear();paint({supported:false,reason:'Owner sign in required'});renderServices({available:false,reason:'Owner sign in required'});allProcesses=[];renderProcesses();renderApps({available:false,reason:'Owner sign in required'});renderVpn({available:false});renderFirewall({available:false,reason:'Owner sign in required'});$('connection-label').textContent='Owner sign in required';}});
