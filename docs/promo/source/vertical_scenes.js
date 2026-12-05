const S={
 s1:[0,4.6,t=>{[['#b1',.15,-4],['#b2',.55,3],['#b3',.95,-3]].forEach(([id,a,r])=>{const k=sg(t,a,.55),el=$(id);el.style.opacity=k;el.style.transform=`translateY(${(1-k)*-160}px) rotate(${r}deg)`});pop($('#c1'),sg(t,1.5,.6))}],
 s2:[4.6,9.2,t=>{const d=sg(t,.1,.4);$('#md2').setAttribute('r',12*d*(1+.25*Math.sin(cl(t/.6)*Math.PI)));$('#mp2').style.strokeDashoffset=1-eio((t-.4)/1.3);pop($('#wm2'),sg(t,1.4,.6),30);pop($('#c2'),sg(t,2.2,.6))}],
 s3c:[9.2,19.4,t=>{
   $('#pg1').style.display=t<3.9?'block':'none';$('#pg2').style.display=(t>=3.9&&t<8.2)?'block':'none';$('#pg3').style.display=t>=8.2?'block':'none';
   $('#path3c').textContent=t<3.9?'sign-in':t<8.2?'verify':'accounts';
   type($('#em'),'alex@example.com',(t-1.1)/.9);type($('#pw'),'xxxxxxxxxxxx',(t-2.3)/.9,true);
   $('#em').className='in'+(t>1&&t<2.2?' f':'');$('#pw').className='in'+(t>=2.2&&t<3.4?' f':'');press($('#go1'),t,3.7);
   const code='482915';$$('#otp div').forEach((d,i)=>{const on=t>6.3+i*.22;d.textContent=on?code[i]:'';d.style.borderColor=on?'#0f4c3f':'#cfdad7'});
   cur($('#cur3c'),[[0,880,600],[1,540,298],[2.2,540,388],[3.5,490,466],[4.4,400,466],[6.2,315,318],[7.5,665,318],[7.9,490,401],[8.6,800,300]].map(([a,x,y])=>[a,490+(x-490)*1.15,90+(y-90)*1.15]),t);
   [['#e1',.5],['#e2',1.2],['#e3',2.6],['#e4',4.2],['#e5',6.4],['#e6',8.4]].forEach(([id,a])=>pop($(id),sg(t,a,.4),20));
   const pk=sg(t,4.6,.6)*(1-sg(t,8.3,.5));const ph=$('#ph3c');ph.style.opacity=cl(pk*1.5);ph.style.transform=`translateY(${(1-pk)*380}px) rotate(-4deg) scale(.85)`;ph.querySelector('.nt').style.opacity=sg(t,5.2,.3)}],
 s9:[19.4,24,t=>{$('#mp9').style.strokeDashoffset=1-eio((t-.1)/1.1);pop($('#wm9'),sg(t,.5,.6),30);pop($('#tg9'),sg(t,1.3,.6));pop($('#ft9'),sg(t,1.9,.6))}]
};
const FADE=.35;
window.render=async function(T){for(const id in S){const [a,b,fn]=S[id],el=document.getElementById(id);
  if(T>=a-1e-6&&T<b){el.style.display='block';const t=T-a;el.style.opacity=Math.min(cl(t/FADE),id==='s9'?1:cl((b-T)/FADE));
   el.querySelectorAll('.cap').forEach(c=>{if(!c.id){const k=sg(t,.25,.5);c.style.opacity=k;c.style.transform=`translateY(${(1-k)*30}px)`}});fn(t);}
  else el.style.display='none';}
  await document.fonts.ready;};
