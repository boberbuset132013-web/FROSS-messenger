import { getApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  getFirestore, doc, collection, query, where, limit, getDoc, setDoc,
  updateDoc, addDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const app = getApp();
const auth = getAuth(app);
const db = getFirestore(app);
const $ = id => document.getElementById(id);
let signedInUser = null;

const LIVE_AUDIO_RATE=8000;
function encodeMuLaw(sample){
  let value=Math.max(-1,Math.min(1,sample))*32768,sign=value<0?0x80:0;
  if(value<0)value=-value;
  value=Math.min(32635,value)+132;
  let exponent=7,mask=0x4000;
  while(exponent>0&&(value&mask)===0){exponent--;mask>>=1}
  const mantissa=(value>>(exponent+3))&0x0f;
  return (~(sign|(exponent<<4)|mantissa))&0xff;
}
function decodeMuLaw(byte){
  const value=(~byte)&0xff,sign=value&0x80,exponent=(value>>4)&7,mantissa=value&0x0f;
  let sample=((mantissa<<3)+132)<<exponent;sample-=132;
  return (sign?-sample:sample)/32768;
}
function stopLiveAudio(call){
  if(!call)return;
  try{call.liveSocket?.close(1000,"call ended")}catch{}
  call.liveSocket=null;
  if(call.audioProcessor){call.audioProcessor.onaudioprocess=null;try{call.audioProcessor.disconnect()}catch{}}
  if(call.audioSource)try{call.audioSource.disconnect()}catch{}
  if(call.remoteGain)try{call.remoteGain.disconnect()}catch{}
  call.audioProcessor=call.audioSource=call.remoteGain=call.audioContext=null;
  call.nextPlaybackAt=0;
}
function resampleToMuLaw(input,inputRate){
  const ratio=inputRate/LIVE_AUDIO_RATE,count=Math.max(1,Math.floor(input.length/ratio)),output=new Uint8Array(count);
  for(let i=0;i<count;i++){
    const from=Math.floor(i*ratio),to=Math.min(input.length,Math.max(from+1,Math.floor((i+1)*ratio)));
    let sum=0;for(let j=from;j<to;j++)sum+=input[j];
    output[i]=encodeMuLaw(sum/(to-from));
  }
  return output;
}
async function startLiveAudio(call){
  if(!call||activeCall!==call||call.liveSocket||call.liveStarting)return;
  call.liveStarting=true;
  try{
    const user=auth.currentUser;if(!user)throw new Error("Сессия входа закончилась.");
    const token=await user.getIdToken(),apiOrigin=window.FROSS?.apiOrigin||window.location.origin;
    const endpoint=new URL(apiOrigin);endpoint.protocol=endpoint.protocol==="https:"?"wss:":"ws:";
    endpoint.pathname="/api/calls/live/"+encodeURIComponent(call.id);endpoint.search="";
    const socket=new WebSocket(endpoint.toString(),["fross","fross-auth."+token]);
    socket.binaryType="arraybuffer";call.liveSocket=socket;
    socket.onopen=async()=>{
      if(activeCall!==call){socket.close();return}
      try{
        const AudioContextClass=window.AudioContext||window.webkitAudioContext;
        if(!AudioContextClass)throw new Error("Браузер не поддерживает аудиосвязь.");
        const context=getCallAudioContext();if(context.state!=="running")await context.resume();
        const source=context.createMediaStreamSource(call.stream);
        const processor=context.createScriptProcessor(8192,1,1),silent=context.createGain();
        const remoteGain=context.createGain();remoteGain.gain.value=call.remoteMuted?0:1;remoteGain.connect(context.destination);if(outputSelect?.value&&typeof context.setSinkId==="function")try{await context.setSinkId(outputSelect.value)}catch(error){console.warn("Output device selection unavailable:",error?.message||error)}
        silent.gain.value=0;source.connect(processor);processor.connect(silent);silent.connect(context.destination);
        call.audioContext=context;call.audioSource=source;call.audioProcessor=processor;call.remoteGain=remoteGain;call.nextPlaybackAt=context.currentTime+.12;
        processor.onaudioprocess=event=>{
          if(activeCall!==call||socket.readyState!==WebSocket.OPEN)return;
          if(!call.stream.getAudioTracks().some(track=>track.enabled&&track.readyState==="live"))return;
          const pcm=resampleToMuLaw(event.inputBuffer.getChannelData(0),context.sampleRate);
          if(pcm.byteLength<=16384&&socket.bufferedAmount<65536)socket.send(pcm.buffer);
        };
        if(context.state!=="running")context.resume().catch(()=>{});
        $( "call-status").textContent="Подключаем собеседника…";
      }catch(error){$( "call-status").textContent=error.message||"Не удалось запустить звук."}
    };
    socket.onmessage=event=>{
      if(activeCall!==call)return;
      if(typeof event.data==="string"){
        let message={};try{message=JSON.parse(event.data)}catch{}
        if(message.type==="peer-joined"||message.type==="peer-present")$("call-status").textContent="Голосовая связь подключена. Говорите!";
        if(message.type==="peer-left")$("call-status").textContent="Собеседник отключился от аудио. Ожидаем повторное подключение…";
        return;
      }
      if(!(event.data instanceof ArrayBuffer)||!call.audioContext||!call.remoteGain)return;
      const samples=new Uint8Array(event.data),context=call.audioContext,buffer=context.createBuffer(1,samples.length,LIVE_AUDIO_RATE),channel=buffer.getChannelData(0);
      for(let i=0;i<samples.length;i++)channel[i]=decodeMuLaw(samples[i]);
      const player=context.createBufferSource();player.buffer=buffer;player.connect(call.remoteGain);
      const start=Math.max(context.currentTime+.08,call.nextPlaybackAt||0);call.nextPlaybackAt=start+buffer.duration;player.start(start);
      player.onended=()=>player.disconnect();
    };
    socket.onerror=()=>{if(activeCall===call)$("call-status").textContent="Ошибка соединения с голосовым сервером."};
    socket.onclose=event=>{if(activeCall===call){call.liveSocket=null;$("call-status").textContent=event.code===1008?"Нет доступа к голосовому каналу.":"Связь с голосовым сервером прервана."}};
  }catch(error){
    if(activeCall===call){call.liveSocket=null;$("call-status").textContent=error.message||"Не удалось подключиться к голосовому серверу."}
  }finally{call.liveStarting=false}
}
let activeCall = null;
let incomingStop = null;
let audioElement = null;
const seenIncoming = new Set();
const micSelect=$("mic-device"),outputSelect=$("audio-device"),remoteScreen=$("remote-screen");
async function refreshCallDevices(){
  if(!navigator.mediaDevices?.enumerateDevices)return;
  try{
    const devices=await navigator.mediaDevices.enumerateDevices();
    const fill=(select,kind,label)=>{if(!select)return;const old=select.value;select.replaceChildren();devices.filter(d=>d.kind===kind).forEach((d,i)=>{const o=document.createElement("option");o.value=d.deviceId;o.textContent=d.label||label+" "+(i+1);select.append(o)});if([...select.options].some(o=>o.value===old))select.value=old};
    fill(micSelect,"audioinput","Микрофон");fill(outputSelect,"audiooutput","Динамик");
  }catch(e){console.warn("Device enumeration failed:",e)}
}
async function changeMicrophone(deviceId){
  const call=activeCall;if(!call||!deviceId||!navigator.mediaDevices?.getUserMedia)return;
  try{
    const next=await navigator.mediaDevices.getUserMedia({audio:{deviceId:{exact:deviceId},echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});
    if(activeCall!==call){next.getTracks().forEach(track=>track.stop());return}
    const track=next.getAudioTracks()[0];if(!track)throw new Error("Устройство не предоставило аудиопоток.");
    if(call.audioSource&&call.audioProcessor){
      try{call.audioSource.disconnect()}catch{}
      const source=call.audioContext.createMediaStreamSource(new MediaStream([track]));
      source.connect(call.audioProcessor);call.audioSource=source;
    }
    call.stream.getAudioTracks().forEach(old=>{call.stream.removeTrack(old);old.stop()});
    call.stream.addTrack(track);await refreshCallDevices();
    $("call-status").textContent="Микрофон переключён.";
  }catch(e){$("call-status").textContent="Не удалось переключить микрофон: "+friendlyCallError(e)}
}
async function changeAudioOutput(deviceId){
  if(!deviceId)return;
  const context=activeCall?.audioContext||getCallAudioContext();
  if(!context||typeof context.setSinkId!=="function"){$("call-status").textContent="Браузер не поддерживает выбор устройства вывода.";return}
  try{await context.setSinkId(deviceId);if(context.state!=="running")await context.resume();$("call-status").textContent="Устройство вывода изменено."}
  catch(e){$("call-status").textContent="Не удалось выбрать устройство вывода: "+e.message}
}
function toggleRemoteAudio(){
  const gain=activeCall?.remoteGain;if(!gain){$("call-status").textContent="Ожидаем аудиосоединение…";return}
  gain.gain.value=gain.gain.value>0?0:1;
  const muted=gain.gain.value===0;activeCall.remoteMuted=muted;$("call-status").textContent=muted?"Звук собеседника выключен.":"Звук собеседника включён.";
  const b=[...$("call-actions").querySelectorAll("button")].find(x=>x.dataset.action==="output");
  if(b){b.setAttribute("aria-pressed",String(muted));b.setAttribute("aria-label",muted?"Включить звук":"Выключить звук")}
}
async function toggleMicrophone(){
  const track=activeCall?.stream?.getAudioTracks()[0];if(!track)return;
  track.enabled=!track.enabled;activeCall.localMuted=!track.enabled;
  const b=[...$("call-actions").querySelectorAll("button")].find(x=>x.dataset.action==="mute");if(b){const label=track.enabled?"Выключить микрофон":"Включить микрофон";b.setAttribute("aria-pressed",String(!track.enabled));b.setAttribute("aria-label",label);b.title=label;b.innerHTML=callIcon({label})+'<span class="call-action-label"></span>';b.querySelector(".call-action-label").textContent=label}
}
if(micSelect)micSelect.onchange=()=>changeMicrophone(micSelect.value);
if(outputSelect)outputSelect.onchange=()=>changeAudioOutput(outputSelect.value);
if(navigator.mediaDevices?.addEventListener)navigator.mediaDevices.addEventListener("devicechange",refreshCallDevices);

let callAudioContext=null,ringOscillators=[],ringGain=null,ringTimer=null;
function getCallAudioContext(){
  const AudioContextClass=window.AudioContext||window.webkitAudioContext;
  if(!AudioContextClass)return null;
  if(!callAudioContext||callAudioContext.state==="closed")callAudioContext=new AudioContextClass();
  return callAudioContext;
}
function unlockCallAudio(){
  try{const context=getCallAudioContext();if(context&&context.state!=="running")void context.resume().catch(()=>{})}
  catch(error){console.warn("FROSS audio unlock failed:",error?.message||error)}
}
document.addEventListener("pointerdown",unlockCallAudio,{once:true,capture:true,passive:true});
document.addEventListener("keydown",unlockCallAudio,{once:true,capture:true});
function stopRingbackTone(){
  if(ringTimer){clearInterval(ringTimer);ringTimer=null}
  if(ringGain&&callAudioContext){
    try{ringGain.gain.cancelScheduledValues(callAudioContext.currentTime);ringGain.gain.setTargetAtTime(0,callAudioContext.currentTime,.035)}catch{}
    try{ringGain.disconnect()}catch{}
  }
  ringGain=null;
  ringOscillators.forEach(oscillator=>{try{oscillator.stop();oscillator.disconnect()}catch{}});
  ringOscillators=[];
}
let lastEndToneCallId="";
function playCallEndTone(callId=""){
  if(callId&&lastEndToneCallId===callId)return;
  if(callId)lastEndToneCallId=callId;
  try{
    const context=getCallAudioContext();if(!context)return;
    const play=()=>{
      const gain=context.createGain();gain.gain.value=0;gain.connect(context.destination);
      const now=context.currentTime;
      [[480,0],[360,.22]].forEach(([frequency,offset])=>{
        const oscillator=context.createOscillator();oscillator.type="sine";oscillator.frequency.value=frequency;
        oscillator.connect(gain);oscillator.start(now+offset);oscillator.stop(now+offset+.14);
        oscillator.onended=()=>oscillator.disconnect();
      });
      gain.gain.setValueAtTime(0,now);gain.gain.linearRampToValueAtTime(.055,now+.025);
      gain.gain.setValueAtTime(.055,now+.12);gain.gain.linearRampToValueAtTime(0,now+.18);
      gain.gain.setValueAtTime(0,now+.22);gain.gain.linearRampToValueAtTime(.05,now+.245);
      gain.gain.setValueAtTime(.05,now+.34);gain.gain.linearRampToValueAtTime(0,now+.39);
      setTimeout(()=>{try{gain.disconnect()}catch{}},800);
    };
    if(context.state==="running")play();
    else context.resume().then(()=>{if(context.state==="running")play()}).catch(error=>console.warn("FROSS call end tone unavailable:",error?.message||error));
  }catch(error){console.warn("FROSS call end tone unavailable:",error?.message||error)}
}
function startRingbackTone(incoming=false){
  stopRingbackTone();
  try{
    const context=getCallAudioContext();if(!context)return;
    const begin=()=>{
      if(context!==callAudioContext||context.state!=="running")return;
      ringGain=context.createGain();ringGain.gain.value=0;ringGain.connect(context.destination);
      const frequencies=incoming?[660,880]:[440,480];
      frequencies.forEach(frequency=>{
        const oscillator=context.createOscillator();oscillator.type="sine";oscillator.frequency.value=frequency;
        oscillator.connect(ringGain);oscillator.start();ringOscillators.push(oscillator);
      });
      const pulse=()=>{
        if(!ringGain||!callAudioContext)return;
        const now=context.currentTime,duration=incoming ? 0.75 : 1.65;
        ringGain.gain.cancelScheduledValues(now);ringGain.gain.setValueAtTime(0,now);
        ringGain.gain.linearRampToValueAtTime(.035,now+.06);
        ringGain.gain.setValueAtTime(.035,now+duration-.08);
        ringGain.gain.linearRampToValueAtTime(0,now+duration);
      };
      pulse();ringTimer=setInterval(pulse,incoming?3200:6000);
    };
    if(context.state==="running")begin();
    else context.resume().then(begin).catch(error=>console.warn("FROSS ringback tone unavailable:",error?.message||error));
  }catch(error){console.warn("FROSS call tone unavailable:",error?.message||error)}
}

function callIcon(action){
  const label=String(action.label||"").toLowerCase();
  if(label.includes("ответить"))return '<svg class="call-action-icon" viewBox="0 0 24 24"><path d="M4 5c0 8.3 6.7 15 15 15h1a1 1 0 0 0 1-1v-3.5a1 1 0 0 0-.8-1l-4-.8a1 1 0 0 0-1 .4l-1.7 2.1a13 13 0 0 1-5.7-5.7L9.9 8.8a1 1 0 0 0 .4-1l-.8-4a1 1 0 0 0-1-.8H5a1 1 0 0 0-1 1z"/></svg>';
  if(label.includes("отклонить")||label.includes("завершить")||label.includes("закрыть"))return '<svg class="call-action-icon" viewBox="0 0 24 24"><path d="M3 14c4.8-4.2 13.2-4.2 18 0l-2.2 3.2a1.5 1.5 0 0 1-1.8.5l-2.5-1.1a1.5 1.5 0 0 1-.9-1.4v-1.1a17 17 0 0 0-3.2 0v1.1a1.5 1.5 0 0 1-.9 1.4L7 17.7a1.5 1.5 0 0 1-1.8-.5z"/></svg>';
  if(label.includes("включить микрофон"))return '<svg class="call-action-icon" viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4m-4 0h8M3 3l18 18"/></svg>';
  if(label.includes("микрофон"))return '<svg class="call-action-icon" viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4m-4 0h8"/></svg>';
  if(label.includes("звук"))return '<svg class="call-action-icon" viewBox="0 0 24 24"><path d="M3 9v6h4l5 4V5L7 9z"/><path d="M16 9a5 5 0 0 1 0 6m2-9a9 9 0 0 1 0 12"/></svg>';
  if(label.includes("экран"))return '<svg class="call-action-icon" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4m-5-9 3-3 2 2 4-4"/></svg>';
  return '<svg class="call-action-icon" viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 6.2A10.8 10.8 0 0 1 21 12a11 11 0 0 1-2.4 3.3M6.2 6.2A11 11 0 0 0 3 12a11 11 0 0 0 18 0M9 9a4 4 0 0 0 6 6"/></svg>';
}
function showCall(title, status, avatarText, actions, profile, callInfo) {
  $("call-title").textContent=title;
  $("call-status").textContent=status||"";
  const codeElement=$("call-code");
  if(codeElement){codeElement.hidden=true;codeElement.textContent=""}
  const avatarElement=$("call-avatar");
  if(profile&&window.FROSS?.renderAvatar)window.FROSS.renderAvatar(avatarElement,profile);
  else{avatarElement.style.backgroundImage="none";avatarElement.style.background="#6f3296";avatarElement.textContent=avatarText||"☎"}
  $("call-actions").replaceChildren();
  const callControls=[];
  if(activeCall?.stream){
    callControls.push({label:activeCall.remoteMuted?"Включить звук":"Выключить звук",onClick:toggleRemoteAudio});
    callControls.push({label:activeCall.localMuted?"Включить микрофон":"Выключить микрофон",onClick:toggleMicrophone});
  }
  const visibleActions=activeCall?.stream?[...callControls,...(actions||[])]:[...(actions||[])];
  for(const action of visibleActions){
    const button=document.createElement("button");
    const label=String(action.label||"Действие");
    button.type="button";button.className=action.danger?"dg":action.primary?"pr":"";
    button.dataset.action=action.video?"video":label.includes("микрофон")?"mute":label.includes("звук")?"output":label.includes("экран")?"screen":label.includes("Ответить")?"answer":label.includes("Отклонить")||label.includes("Завершить")?"hangup":"other";
    button.disabled=!!action.disabled;
    button.setAttribute("aria-label",label);button.title=label;
    button.setAttribute("aria-pressed",String(label==="Выключить микрофон"||label==="Выключить звук"));
    button.innerHTML=callIcon(action)+'<span class="call-action-label"></span>';
    button.querySelector(".call-action-label").textContent=label;
    if(action.onClick)button.onclick=action.onClick;
    $("call-actions").append(button);
  }
  const incoming=(actions||[]).some(action=>String(action.label||"").includes("Ответить"));
  $("call-layer").dataset.callPhase=incoming?"incoming":activeCall?.role||"outgoing";
  $("call-layer").classList.add("open");
  refreshCallDevices();
}
function hideCall() {
  stopRingbackTone();
  $("call-layer")?.classList.remove("open");
}
function stopMedia() {
  stopRingbackTone();
  const call=activeCall;
  if(call?.docStop)call.docStop();
  stopLiveAudio(call);
  if(call?.stream)call.stream.getTracks().forEach(track=>track.stop());
  if(remoteScreen){remoteScreen.pause();remoteScreen.srcObject=null;remoteScreen.style.display="none"}
  if($("call-layer"))delete $("call-layer").dataset.callPhase;
  if(audioElement){audioElement.pause();audioElement.srcObject=null;audioElement.remove();audioElement=null}
  activeCall=null;hideCall();
}
async function finishCall(status = "ended") {
  const call = activeCall;
  if (!call) return;
  playCallEndTone(call.id);
  try {
    await updateDoc(call.ref,{status,endedAt:serverTimestamp(),updatedAt:serverTimestamp()});
  } catch (e) {
    console.warn("Could not update call state:", e);
  }
  stopMedia();
}
function watchCallDocument(callId) {
  const call=activeCall;if(!call)return;
  call.docStop=onSnapshot(doc(db,"calls",callId),snapshot=>{
    if(!snapshot.exists()||activeCall!==call)return;
    const data=snapshot.data();
    if(data.status==="declined"){
      playCallEndTone(callId);stopRingbackTone();$("call-status").textContent="Собеседник отклонил звонок.";
      setTimeout(()=>{if(activeCall===call)stopMedia()},1200);return;
    }
    if(data.status==="ended"){
      playCallEndTone(callId);stopRingbackTone();$("call-status").textContent="Звонок завершён.";
      setTimeout(()=>{if(activeCall===call)stopMedia()},700);return;
    }
    if(call.role==="caller"&&data.status==="accepted"&&!call.liveSocket&&!call.liveStarting){
      stopRingbackTone();$("call-status").textContent="Собеседник ответил. Подключаем голосовой канал…";void startLiveAudio(call);
    }
  },error=>{$("call-status").textContent="Связь с сервером потеряна: "+error.message});
}
async function getMicrophone() {
  if(!window.isSecureContext)throw new Error("Для звонка открой FROSS по защищённому адресу HTTPS.");
  const mediaDevices=navigator.mediaDevices;
  if(!mediaDevices?.getUserMedia)throw new Error("Этот браузер не предоставляет доступ к микрофону. Обнови Chrome.");
  try{return await mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false})}
  catch(error){
    if(["OverconstrainedError","ConstraintNotSatisfiedError","NotFoundError"].includes(error?.name))return await mediaDevices.getUserMedia({audio:true,video:false});
    throw error;
  }
}
async function generateCallIdentity(){
  for(let attempt=0;attempt<12;attempt++){
    const random=new Uint32Array(2);crypto.getRandomValues(random);
    const callId=String(100000000+(random[0]%900000000));
    const reference=doc(db,"calls",callId);
    if(!(await getDoc(reference)).exists()){
      return {callId,callCode:String(random[1]%10000).padStart(4,"0"),reference};
    }
  }
  throw new Error("Не удалось создать уникальный ID звонка. Попробуй ещё раз.");
}
function friendlyCallError(error){
  const code=error?.code||"",name=error?.name||"";
  if(code==="permission-denied")return "Firebase запретил доступ к звонку. Проверь публикацию новых правил Firestore.";
  if(code==="unavailable")return "Firebase временно недоступен. Проверь интернет и повтори звонок.";
  if(code==="unauthenticated")return "Сессия закончилась. Войди в FROSS заново.";
  if(name==="NotAllowedError"||name==="SecurityError")return "Chrome не разрешил доступ к микрофону. Разреши микрофон для сайта FROSS в настройках Chrome и проверь, что доступ к микрофону включён в Android.";
  if(name==="NotFoundError")return "Chrome не обнаружил микрофон. Проверь, что микрофон подключён и доступен системе.";
  if(name==="NotReadableError"||name==="AbortError")return "Микрофон занят другим приложением или не отвечает. Закрой другие приложения, использующие микрофон, и попробуй снова.";
  if(name==="OverconstrainedError"||name==="ConstraintNotSatisfiedError")return "Chrome не поддерживает выбранные параметры микрофона. Попробуй другое устройство ввода.";
  if(name==="TypeError")return "Не удалось получить доступ к микрофону. Открой FROSS в актуальном Chrome по HTTPS.";
  return error?.message||"Не удалось выполнить действие со звонком.";
}
function callDisplayName(profile){
  // Calls identify accounts by their unique username, never by the editable display nickname.
  const username=String(profile?.username||profile?.usernameLower||profile?.handle||"").trim().replace(/^@/,"");
  return username ? "@"+username : "Собеседник";
}
async function startOutgoingCall() {
  unlockCallAudio();
  if (activeCall) {
    $("call-status").textContent = "Сначала завершите текущий звонок.";
    return;
  }
  const profile = window.FROSS?.profile;
  const chatId = window.FROSS?.chatId;
  if (!profile || !chatId || chatId === "general") return;
  try {
    const chatSnap = await getDoc(doc(db,"chats",chatId));
    if (!chatSnap.exists()) throw new Error("Чат не найден.");
    const chat = chatSnap.data();
    const calleeUid = (chat.memberUids || []).find(uid => uid !== profile.uid);
    if (!calleeUid) throw new Error("Не удалось определить собеседника.");
    let peerProfile = (chat.memberProfiles || []).find(item => item.uid === calleeUid) || {};
    try {
      const latestProfile=await getDoc(doc(db,"publicUsers",calleeUid));
      if(latestProfile.exists())peerProfile={...peerProfile,...latestProfile.data()};
    } catch(error) { console.warn("Could not refresh call profile:",error); }
    peerProfile.uid=calleeUid;
    const peerLabel=callDisplayName(peerProfile);
    showCall(peerLabel,"Запрашиваем микрофон…",peerLabel[0]||"☎", [
      {label:"Отменить",danger:true,onClick:()=>finishCall("ended")}
    ],peerProfile);
    const stream = await getMicrophone();
    await refreshCallDevices();
    const {callId,callCode,reference:callRef}=await generateCallIdentity();
    const participantUids=[profile.uid,calleeUid];
    await setDoc(callRef,{
      chatId,callId,callCode,callerUid:profile.uid,calleeUid,participantUids,
      status:"preparing",createdAt:serverTimestamp()
    });
    await updateDoc(callRef,{status:"ringing",updatedAt:serverTimestamp()});
    activeCall={id:callId,callCode,ref:callRef,role:"caller",stream,peerProfile,liveSocket:null,liveStarting:false};
    showCall(callDisplayName(peerProfile),"Вызов… идут гудки",callDisplayName(peerProfile)[0]||"☎",[
      {label:"Завершить",danger:true,onClick:()=>finishCall("ended")}
    ],peerProfile,{id:callId,code:callCode});
    startRingbackTone(false);
    watchCallDocument(callId);
  } catch (e) {
    console.error("Call start failed:",e);
    if (activeCall) stopMedia();
    $("call-status").textContent = friendlyCallError(e);
    showCall("Не удалось позвонить",e.message||"Проверьте микрофон и настройки Firebase.","!",[
      {label:"Закрыть",onClick:hideCall}
    ]);
  }
}
async function showIncomingCall(snapshot) {
  if (activeCall) return;
  const data = snapshot.data(), callId = snapshot.id;
  if (seenIncoming.has(callId)) return;
  seenIncoming.add(callId);
  let caller = {};
  try {
    const profile = await getDoc(doc(db,"publicUsers",data.callerUid));
    if (profile.exists()) caller = profile.data();
  } catch {}
  if (activeCall) return;
  caller.uid=data.callerUid;
  window.FROSS?.notifyIncomingCall?.(caller,callId);
  showCall(callDisplayName(caller),"Входящий звонок",callDisplayName(caller)[0]||"☎",[
    {label:"Отклонить",danger:true,onClick:async()=>{
      unlockCallAudio();playCallEndTone(callId);
      try { await updateDoc(doc(db,"calls",callId),{status:"declined",endedAt:serverTimestamp()}); } catch(e) { console.warn(e); }
      stopRingbackTone();hideCall();
    }},
    {label:"Ответить",primary:true,onClick:()=>{unlockCallAudio();stopRingbackTone();acceptCall(callId,data,caller)}}
  ],caller,{id:data.callId||callId,code:data.callCode||""});
  startRingbackTone(true);
}
async function acceptCall(callId, data, caller) {
  unlockCallAudio();
  if (activeCall) return;
  try {
    $("call-status").textContent = "Запрашиваем доступ к микрофону…";
    const stream = await getMicrophone();
    await refreshCallDevices();
    const callRef=doc(db,"calls",callId);
    activeCall={id:callId,callCode:data.callCode||"",ref:callRef,role:"callee",stream,peerProfile:caller,liveSocket:null,liveStarting:false};
    await updateDoc(callRef,{status:"accepted",acceptedAt:serverTimestamp(),updatedAt:serverTimestamp()});
    await startLiveAudio(activeCall);
    showCall(callDisplayName(caller),"Соединяемся…",callDisplayName(caller)[0]||"☎",[
      {label:"Завершить",danger:true,onClick:()=>finishCall("ended")}
    ],caller,{id:data.callId||callId,code:data.callCode||""});
    stopRingbackTone();
    watchCallDocument(callId);
  } catch (e) {
    console.error("Could not answer call:",e);
    try { await updateDoc(doc(db,"calls",callId),{status:"declined",endedAt:serverTimestamp()}); } catch {}
    if (activeCall) stopMedia();
    showCall("Не удалось ответить",friendlyCallError(e),"!",[
      {label:"Закрыть",onClick:hideCall}
    ]);
  }
}
function listenForCalls(uid) {
  if (incomingStop) incomingStop();
  const callsQuery = query(collection(db,"calls"),where("calleeUid","==",uid),limit(10));
  incomingStop = onSnapshot(callsQuery,snapshot => {
    for (const change of snapshot.docChanges()) {
      const data = change.doc.data();
      if(data.status==="ringing"){
        const createdAt=data.createdAt?.toMillis?.()||0;
        if(createdAt&&Date.now()-createdAt>90*1000){
          updateDoc(doc(db,"calls",change.doc.id),{status:"ended",endedAt:serverTimestamp(),updatedAt:serverTimestamp()}).catch(()=>{});
          seenIncoming.delete(change.doc.id);
          continue;
        }
        showIncomingCall(change.doc);
      }else seenIncoming.delete(change.doc.id);
    }
  },error => console.error("Incoming call listener:",error));
}

const callButton = $("call");
if (callButton) callButton.addEventListener("click",startOutgoingCall);

onAuthStateChanged(auth,user => {
  signedInUser = user;
  if (incomingStop) {
    incomingStop();
    incomingStop = null;
  }
  if (!user) {
    if (activeCall) finishCall("ended");
    else stopMedia();
    seenIncoming.clear();
    return;
  }
  listenForCalls(user.uid);
});

window.addEventListener("beforeunload",() => {
  if (activeCall?.stream) activeCall.stream.getTracks().forEach(track => track.stop());
});
