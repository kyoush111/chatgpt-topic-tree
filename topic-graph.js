const W=154,H=66;
const make=(tag,cls,text)=>{
  const node=document.createElement(tag);
  node.className=cls;
  if(text!=null)node.textContent=text;
  return node;
};
const palette=["#29ae90","#8283ed","#e69b45","#3c9fd5","#d77591","#91ac48"];
function layout(topics,title,vertical){
  const map=new Map(topics.map(t=>[t.id,{...t,children:[]}]));
  const roots=[];
  for(const p of map.values())(map.get(p.parentId)?.children??roots).push(p);
  const root=roots.length===1?roots[0]:{id:"@overview",title,overview:true,children:roots};
  function measure(p){
    p.size=Math.max(1,p.children.reduce((n,c)=>n+measure(c),0));return p.size;
  }
  measure(root);
  const points=[];
  function place(p,x,y,side,color,depth){
    Object.assign(p,{x,y,color,depth});points.push(p);
    let start=y-p.size*47;
    for(const child of p.children){
      child.parent=p;
      place(child,x+side*230,start+child.size*47,side,color,depth+1);
      start+=child.size*94;
    }
  }
  if(vertical){
    function descend(p,x,level,color){
      Object.assign(p,{x,y:level*124,color,depth:level});points.push(p);
      let start=x-p.size*91;
      p.children.forEach((c,i)=>{
        c.parent=p;descend(c,start+c.size*91,level+1,level?color:palette[i%6]);start+=c.size*182;
      });
    }
    descend(root,0,0,palette[0]);
  }else{
    points.push(Object.assign(root,{x:0,y:0,depth:0,color:palette[0]}));
    const totals=[0,0];
    root.children.forEach((c,i)=>{
      c.parent=root;c.side=totals[0]<=totals[1]?0:1;totals[c.side]+=c.size;
    });
    const start=totals.map(n=>-n*47);
    root.children.forEach((c,i)=>{
      const side=c.side?-1:1;
      place(c,230*side,start[c.side]+c.size*47,side,palette[i%6],1);
      start[c.side]+=c.size*94;
    });
  }
  return points;
}

export function topicGraph({conversationId,topics,relations,conversationTitle,outline,selected,state,onSelect,onOrganize,onWide,hierarchyStatus}){
  const key=JSON.stringify([topics,relations,selected,outline,conversationTitle,!!onWide,!!onOrganize,hierarchyStatus]);
  if(state.key===key && state.section){
    if(state.center){state.center=false;state.focus();}
    return state.section;
  }
  if(state.drag && state.section){state.pending=true;return state.section;}
  state.key=key;
  const prefix="canvas.v1."+conversationId;
  const vertical=localStorage.getItem(prefix)==="tree";
  const storage=prefix+(vertical?".tree":".mind");
  const points=layout(topics,outline?.title||conversationTitle||"当前对话",vertical);
  const byId=new Map(points.map(p=>[p.id,p]));
  const active=byId.get(selected)||points[0];
  const path=new Set();
  for(let p=active;p;p=p.parent)path.add(p);
  let saved={};
  try{saved=JSON.parse(localStorage.getItem(storage)||"{}");}catch{}
  const section=state.section??=make("section","graph-card");
  section.setAttribute("aria-label","话题图谱");
  const toolbar=make("div","graph-toolbar"),controls=make("div","graph-controls");
  const stage=state.scroller??=make("div","graph-scroll");
  stage.tabIndex=0;stage.setAttribute("aria-label","自由画布，方向键平移，按住 Shift 拖动分支");
  const world=make("div","graph-world");
  const svg=tag=>document.createElementNS("http://www.w3.org/2000/svg",tag);
  const edges=svg("svg");
  edges.classList.add("graph-edges");edges.setAttribute("aria-hidden","true");world.append(edges);
  const lines=[];
  function link(a,b,cross){
    if(!a||!b)return;
    const line=svg("path");
    line.setAttribute("class",cross?"graph-cross"+([a,b].includes(active)?" cross-active":""):"graph-line"+(path.has(b)?" path-active":""));
    line.style.stroke=cross?"var(--muted)":b.color;
    edges.append(line);lines.push({a,b,line,cross});
  }
  for(const r of relations)link(byId.get(r.from),byId.get(r.to),true);
  for(const p of points){
    if(p.parent)link(p.parent,p,false);
    const pos=saved[p.id];
    if(pos?.every?.(Number.isFinite)&&pos.length===2)[p.x,p.y]=pos;
    const tile=p.tile=make(p.overview?"div":"button","graph-node");
    tile.dataset.nodeId=p.id;
    tile.style.setProperty("--branch",p.color);
    if(!p.depth)tile.classList.add("graph-root");
    if(p.structural&&!p.turnCount)tile.classList.add("graph-structure");
    if(!p.overview){
      tile.type="button";tile.classList.add("topic-title");tile.dataset.focusKey="topic-"+p.id;
      tile.setAttribute("aria-pressed",String(p===active));
      tile.onclick=()=>onSelect(p.id);
    }
    tile.title=p.title;
    tile.append(make("span","graph-node-title",p.title));
    if(p.turnCount)tile.append(make("span","graph-node-count",p.turnCount+" 轮"));
    world.append(tile);
  }
  function draw(){
    for(const p of points)p.tile.style.transform="translate("+(p.x-W/2)+"px,"+(p.y-H/2)+"px)";
    for(const {a,b,line,cross} of lines){
      const dx=b.x-a.x,dy=b.y-a.y;
      const cx=(a.x+b.x)/2,cy=(a.y+b.y)/2;
      const curve=cross?"Q "+cx+" "+(cy-65):Math.abs(dx)>Math.abs(dy)*1.25?
        "C "+cx+" "+a.y+" "+cx+" "+b.y:"C "+a.x+" "+cy+" "+b.x+" "+cy;
      line.setAttribute("d","M "+a.x+" "+a.y+" "+curve+" "+b.x+" "+b.y);
    }
  }
  const percent=make("span","zoom-label");
  const camera=state.camera??={x:0,y:0,z:1};
  function paint(){
    const x=stage.clientWidth/2-camera.x*camera.z,y=stage.clientHeight/2-camera.y*camera.z;
    world.style.transform="translate("+x+"px,"+y+"px) scale("+camera.z+")";
    stage.style.backgroundPosition=x+"px "+y+"px, center";
    percent.textContent=Math.round(camera.z*100)+"%";
  }
  function fit(initial=false){
    const xs=points.map(p=>p.x),ys=points.map(p=>p.y);
    const left=Math.min(...xs),right=Math.max(...xs),top=Math.min(...ys),bottom=Math.max(...ys);
    camera.z=Math.min(1.15,(stage.clientWidth-32)/(right-left+W),(stage.clientHeight-42)/(bottom-top+H));
    camera.x=(left+right)/2;camera.y=(top+bottom)/2;
    if(initial&&camera.z<.55){camera.z=.8;camera.x=active.x;camera.y=active.y;}
    state.fit=!initial||camera.z!==.8;paint();
  }
  state.focus=()=>{state.fit=false;camera.x=active.x;camera.y=active.y;camera.z=Math.max(1,camera.z);paint();};
  function zoom(factor,x=0,y=0){
    const old=camera.z;
    camera.z=Math.min(3,Math.max(Math.min(.05,old),old*factor));
    camera.x+=x*(1/old-1/camera.z);camera.y+=y*(1/old-1/camera.z);state.fit=false;paint();
  }
  function control(label,title,fn){
    const b=make("button","graph-control",label);b.title=title;b.type="button";b.setAttribute("aria-label",title);b.onclick=fn;controls.append(b);return b;
  }
  function reset(change){
    if(change)localStorage.setItem(prefix,vertical?"mind":"tree");
    else localStorage.removeItem(storage);
    state.key=null;state.initial=true;onSelect(selected);
  }
  control(vertical?"思维图":"层级树","切换默认布局，各自保留手动位置",()=>reset(true));
  control("−","缩小图谱",()=>zoom(.8));controls.append(percent);control("+","放大图谱",()=>zoom(1.25));
  control("适应","查看全图",()=>fit());control("定位","居中选中话题",state.focus);
  control("复位","清除当前布局中的手动位置",()=>reset(false));
  if(onWide)control("宽屏打开","在新标签页打开宽屏图谱",onWide).classList.add("graph-wide");
  if(onOrganize)control("重整层级","用模型重新整理概念层级",onOrganize).dataset.focusKey="organize-topics";
  toolbar.append(controls);
  const hint=make("div","graph-status",hierarchyStatus||"拖动节点自由摆放 · Shift 拖整支 · 滚轮缩放");
  stage.replaceChildren(world);section.replaceChildren(toolbar,stage,hint);
  if(outline?.scope)section.prepend(make("p","graph-overview",outline.scope));
  draw();
  stage.onwheel=e=>{
    e.preventDefault();if(state.drag)return;
    const r=stage.getBoundingClientRect();
    zoom(Math.exp(-Math.max(-220,Math.min(220,e.deltaY*(e.deltaMode?16:1)))*.0016),e.clientX-r.left-r.width/2,e.clientY-r.top-r.height/2);
  };
  stage.onkeydown=e=>{
    if(!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key))return;
    e.preventDefault();state.fit=false;
    camera.x+=((e.key==="ArrowRight")-(e.key==="ArrowLeft"))*50/camera.z;
    camera.y+=((e.key==="ArrowDown")-(e.key==="ArrowUp"))*50/camera.z;paint();
  };
  stage.onpointerdown=e=>{
    if(state.drag||e.button!==0)return;
    const node=byId.get(e.target.closest("[data-node-id]")?.dataset.nodeId);
    const moved=[];
    function collect(p){moved.push({p,x:p.x,y:p.y});if(e.shiftKey)p.children.forEach(collect);}
    if(node)collect(node);
    state.drag={id:e.pointerId,x:e.clientX,y:e.clientY,moved,cx:camera.x,cy:camera.y};
    (node?.tile||stage).setPointerCapture(e.pointerId);
  };
  stage.onpointermove=e=>{
    const d=state.drag;if(!d||d.id!==e.pointerId)return;
    const x=e.clientX-d.x,y=e.clientY-d.y;
    if(!d.started&&Math.hypot(x,y)<4)return;
    d.started=true;state.fit=false;stage.classList.add("dragging");
    if(!d.moved.length){
      camera.x=d.cx-x/camera.z;camera.y=d.cy-y/camera.z;paint();
    }else{
      for(const item of d.moved){
        item.p.x=item.x+x/camera.z;item.p.y=item.y+y/camera.z;
        item.p.tile.classList.add("moving");
      }
      draw();
    }
  };
  stage.onpointerup=stage.onpointercancel=stage.onlostpointercapture=e=>{
    const d=state.drag;if(!d||e.pointerId!==d.id)return;
    state.drag=null;stage.classList.remove("dragging");
    if(d.started&&d.moved.length){
      for(const {p} of d.moved){p.tile.classList.remove("moving");saved[p.id]=[p.x,p.y];}
      try{localStorage.setItem(storage,JSON.stringify(saved));}catch{hint.textContent="本次位置未保存，本地空间不足。";}
      const stop=ev=>{ev.stopPropagation();ev.preventDefault();};
      stage.addEventListener("click",stop,true);setTimeout(()=>stage.removeEventListener("click",stop,true),0);
    }
    if(state.pending){state.pending=false;state.key=null;onSelect(selected);}
  };
  state.resize=()=>{
    if(!world.isConnected||!stage.clientWidth)return;
    if(state.center){state.center=false;state.focus();}
    else if(state.initial!==false){state.initial=false;fit(true);}
    else if(state.fit)fit();else paint();
  };
  if(!state.observer){
    state.observer=new ResizeObserver(()=>state.resize());state.observer.observe(stage);
  }
  requestAnimationFrame(state.resize);
  return section;
}

