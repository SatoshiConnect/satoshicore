/* Standalone viewer motion controls for the static Chappie page. */
(function () {
  'use strict';
  // The local Rust dashboard has its own controller; this file is for the
  // standalone public /chappie/ viewer only.
  if (!location.pathname.startsWith('/chappie/')) return;
  const state = {
    ready: false, bones: new Map(), base: new Map(), basePos: new Map(), root: null,
    held: new Set(), stick: { x: 0, y: 0 }, forwardToggle: false, running: false,
    crouched: false, zoomed: false, phase: 0, yaw: 0,
    action: null, pose: 'neutral', last: 0,
  };
  const sides = ['L', 'R'];
  const qy = (Q, a) => new Q(0, Math.sin(a / 2), 0, Math.cos(a / 2));
  const qx = (Q, a) => new Q(Math.sin(a / 2), 0, 0, Math.cos(a / 2));

  function init() {
    const v = window.__viewer;
    if (!v || !v.ready || !v.model || state.ready) return;
    state.ready = true;
    state.root = { p: v.model.position.clone(), q: v.model.quaternion.clone() };
    v.model.traverse((o) => {
      if (!o.isBone) return;
      state.bones.set(o.name, o);
      state.base.set(o.name, o.quaternion.clone());
      state.basePos.set(o.name, o.position.clone());
    });
  }
  function setJoint(name, x, y, z, offsetY = 0) {
    const b = state.bones.get(name), base = state.base.get(name), basePos = state.basePos.get(name);
    if (!b || !base) return;
    const E = b.rotation.constructor, Q = b.quaternion.constructor;
    const delta = new Q().setFromEuler(new E(x, y, z, 'XYZ'));
    b.quaternion.copy(base).multiply(delta);
    if (basePos) { b.position.copy(basePos); b.position.y += offsetY; }
  }
  function poseAngles() {
    if (state.crouched) return { hip: -0.42, knee: 1.10, arms: 0.22, head: 0 };
    if (state.pose === 'guard') return { hip: -0.08, knee: 0.12, arms: 0.56, head: 0 };
    if (state.pose === 'wave_ready') return { hip: 0, knee: 0, arms: 0, wave: 1.08, head: 0 };
    if (state.pose === 'look_left') return { hip: 0, knee: 0, arms: 0, head: 0.55 };
    return { hip: 0, knee: 0, arms: 0, head: 0 };
  }
  function putPose(p) {
    const r = Math.PI / 180;
    const hip = p.hip || 0, knee = p.knee || 0;
    for (const s of sides) {
      setJoint('Upperleg.3.' + s, hip, 0, 0);
      setJoint('Knee.1.' + s, knee, 0, 0);
      setJoint('Ankle.3.' + s, -(hip + knee), 0, 0);
      setJoint('UpperArm.2.' + s, 0, 0, s === 'L' ? -(p.arms || 0) : (p.wave || p.arms || 0));
    }
    setJoint('Head', 0, p.head || 0, 0);
    void r;
  }
  function animate(dt, now) {
    init();
    if (!state.ready) return;
    const v = window.__viewer, model = v.model;
    const held = state.held;
    const badge = document.getElementById('anim-badge');
    const back = held.has('KeyS') || state.stick.y > .18;
    const forward = held.has('KeyW') || state.forwardToggle || state.stick.y < -.18;
    const keyboardTurn = (held.has('KeyD') ? 1 : 0) - (held.has('KeyA') ? 1 : 0);
    const turn = Math.max(-1, Math.min(1, keyboardTurn + state.stick.x));
    const running = !state.crouched && (state.running || held.has('ShiftLeft') || held.has('ShiftRight'));

    if (state.action) {
      const a = state.action, p = Math.max(0, Math.min(1, (now - a.start) / a.duration));
      const jump = a.type === 'jump';
      const hip = jump ? (p < .20 ? .13 : .04) : -.46;
      const knee = jump ? (p < .20 ? .82 : .44) : .96;
      const arms = jump ? (p < .20 ? .15 : .86) : 1.0;
      putPose({ hip, knee, arms, wave: arms });
      if (jump) {
        model.position.copy(a.position);
        model.position.y += .46 * Math.sin(Math.PI * p);
        model.quaternion.copy(a.quaternion);
      } else {
        const angle = 2 * Math.PI * p, Q = model.quaternion.constructor;
        model.position.copy(a.position);
        model.position.y += .42 * Math.sin(Math.PI * p);
        model.quaternion.copy(a.quaternion).multiply(qx(Q, angle));
      }
      if (badge) { badge.classList.add('on'); badge.classList.remove('walking'); badge.textContent = jump ? 'JUMP · viewer animation' : 'FLIP · viewer animation'; }
      document.querySelectorAll('[data-motion="jump"], [data-motion="flip"]').forEach((b) => b.classList.toggle('on', b.dataset.motion === a.type));
      if (p >= 1) { state.action = null; model.position.copy(a.position); model.quaternion.copy(a.quaternion); }
      return;
    }

    const walking = forward || back;
    const turning = Math.abs(turn) > .08;
    const moving = walking || turning;
    const analogStride = Math.abs(state.stick.y) > .18 ? Math.abs(state.stick.y) : 1;
    const speed = state.crouched ? .75 : running ? 3.0 : 1.3;
    // The skinned leg has its visible shin on Lowerleg.2. The similarly named
    // Lowerleg.1 / Ankle.3 chain is an IK helper and does not drive the mesh.
    const strideLength = state.crouched ? 0.95 : running ? 1.75 : 1.15;
    if (walking) state.phase += dt * (speed * analogStride / strideLength) * Math.PI * 2;
    if (turn) state.yaw += turn * dt * 1.65;
    const p = poseAngles();
    if (walking) {
      const amp = state.crouched ? .30 : running ? .82 : .62, dir = back ? -1 : 1;
      for (const [s, phase] of [['L', state.phase], ['R', state.phase + Math.PI]]) {
        // With +Z as forward, negative hip X puts the foot forward. Keep the
        // knee straight during stance and flex it only while that leg swings.
        const h = -dir * amp * Math.cos(phase);
        const swingLift = Math.pow(Math.max(0, -Math.sin(phase)), 1.35);
        const k = state.crouched ? .48 + .42 * swingLift : (running ? 1.18 : .92) * swingLift;
        setJoint('Upperleg.3.' + s, h, 0, 0);
        setJoint('Knee.1.' + s, k, 0, 0);
        // Lowerleg.2 is the weighted shin in the GLB. Counter the parent
        // rotations here so this visible shin and boot swing as one leg.
        setJoint('Lowerleg.2.' + s, -(h + k), 0, 0);
        const arm = (running ? .55 : .40) * Math.sin(phase);
        setJoint('UpperArm.2.' + s, 0, 0, s === 'L' ? arm : -arm);
      }
      const Q = model.quaternion.constructor;
      model.quaternion.copy(qy(Q, state.yaw).multiply(state.root.q));
      if (walking) {
        const V = model.position.constructor;
        const heading = new V(0, 0, back ? -1 : 1).applyQuaternion(model.quaternion);
        const step = speed * analogStride * dt;
        const delta = heading.multiplyScalar(step);
        state.root.p.add(delta);
        if (window.__viewer.camera && window.__viewer.controls) {
          window.__viewer.camera.position.add(delta);
          window.__viewer.controls.target.add(delta);
          if (window.__viewer.ground) window.__viewer.ground.position.add(delta);
          if (window.__viewer.contactShadow) window.__viewer.contactShadow.position.add(delta);
        }
      }
      model.position.copy(state.root.p);
      model.position.y += (running ? .055 : .035) * Math.abs(Math.sin(state.phase * 2)) - (state.crouched ? .24 : 0);
    } else {
      putPose(p);
      model.position.copy(state.root.p);
      if (state.crouched) model.position.y -= .24;
    }
    const Q = model.quaternion.constructor;
    model.quaternion.copy(qy(Q, state.yaw).multiply(state.root.q));
    if (badge) { badge.classList.toggle('on', true); badge.classList.toggle('walking', walking); badge.textContent = walking ? (running ? 'RUN · moving' : state.crouched ? 'CROUCH · moving' : 'WALK · moving') : turning ? 'TURNING' : state.crouched ? 'CHAPPIE · crouched' : 'CHAPPIE · ready'; }
    document.querySelectorAll('[data-motion="walk"], [data-motion="run"], [data-motion="crouch"]').forEach((b) => {
      b.classList.toggle('on', b.dataset.motion === 'run' ? running && forward : b.dataset.motion === 'crouch' ? state.crouched : !running && forward);
    });
  }
  function beginAction(type) {
    init();
    if (!state.ready) return;
    state.forwardToggle = false;
    state.running = false;
    state.crouched = false;
    state.action = { type, start: performance.now(), duration: type === 'jump' ? .82 : 1.55,
      position: window.__viewer.model.position.clone(), quaternion: window.__viewer.model.quaternion.clone() };
    const badge = document.getElementById('anim-badge');
    if (badge) { badge.classList.add('on'); badge.classList.remove('walking'); badge.textContent = type === 'jump' ? 'JUMP' : 'FLIP'; }
  }
  function stop() {
    state.forwardToggle = false; state.running = false; state.held.clear(); state.action = null;
    if (state.ready) { window.__viewer.model.position.copy(state.root.p); window.__viewer.model.quaternion.copy(state.root.q); }
    state.stick.x = 0; state.stick.y = 0;
    const knob = document.getElementById('stick-knob');
    if (knob) { knob.style.setProperty('--stick-x', '0px'); knob.style.setProperty('--stick-y', '0px'); }
    document.querySelectorAll('[data-motion]').forEach((b) => b.classList.remove('on'));
  }
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest && ev.target.closest('button');
    if (!b) return;
    if (b.dataset.camera === 'zoom') {
      const v = window.__viewer;
      if (v && v.camera && v.controls) {
        const target = v.controls.target, ratio = state.zoomed ? 1 / .62 : .62;
        v.camera.position.sub(target).multiplyScalar(ratio).add(target);
        v.controls.update(); state.zoomed = !state.zoomed; b.classList.toggle('on', state.zoomed);
      }
    } else if (b.dataset.camera === 'reset') {
      const v = window.__viewer;
      if (v && v.model && v.setView) {
        const target = v.model.position.clone();
        target.y += v.size.y * .5;
        v.setView('3q', target);
      }
      state.zoomed = false;
      const zoom = document.querySelector('[data-camera="zoom"]'); if (zoom) zoom.classList.remove('on');
    } else if (b.dataset.motion === 'crouch') {
      state.crouched = !state.crouched;
      if (state.crouched) state.running = false;
    } else if (b.dataset.motion === 'walk' || b.dataset.motion === 'run') {
      const run = b.dataset.motion === 'run';
      const same = state.forwardToggle && state.running === run;
      state.forwardToggle = !same; state.running = !same && run;
      if (run && !same) state.crouched = false;
    } else if (b.dataset.motion === 'jump' || b.dataset.motion === 'flip') beginAction(b.dataset.motion);
    else if (b.dataset.motion === 'stop') stop();
    else if (b.dataset.pose) { state.pose = b.dataset.pose; document.querySelectorAll('[data-pose]').forEach((x) => x.classList.toggle('on', x === b)); }
  });
  // Start one-shot moves on touch immediately; mobile browsers may delay click
  // after pointer capture while the virtual pad is being held.
  document.querySelectorAll('[data-motion="jump"], [data-motion="flip"]').forEach((b) => {
    b.addEventListener('pointerdown', (ev) => { ev.preventDefault(); beginAction(b.dataset.motion); });
    b.addEventListener('click', (ev) => { ev.preventDefault(); beginAction(b.dataset.motion); });
  });
  function keyDown(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target && ev.target.tagName)) return;
    if (['KeyW','KeyS','KeyA','KeyD','ShiftLeft','ShiftRight'].includes(ev.code)) { ev.preventDefault(); state.held.add(ev.code); }
    if (!ev.repeat && ev.code === 'Space') { ev.preventDefault(); beginAction('jump'); }
    if (!ev.repeat && ev.code === 'KeyF') { ev.preventDefault(); beginAction('flip'); }
  }
  window.addEventListener('keydown', keyDown);
  window.addEventListener('keyup', (ev) => state.held.delete(ev.code));
  window.addEventListener('blur', () => { state.held.clear(); state.stick.x = 0; state.stick.y = 0; });
  const pad = document.getElementById('touch-pad'), knob = document.getElementById('stick-knob');
  if (pad && knob) {
    const moveStick = (ev) => {
      const r = pad.getBoundingClientRect(), dx = ev.clientX - (r.left + r.width / 2), dy = ev.clientY - (r.top + r.height / 2);
      const max = r.width * .34, len = Math.hypot(dx, dy), scale = len > max ? max / len : 1;
      const x = dx * scale, y = dy * scale;
      state.stick.x = x / max; state.stick.y = y / max;
      knob.style.setProperty('--stick-x', x + 'px'); knob.style.setProperty('--stick-y', y + 'px');
    };
    const resetStick = (ev) => {
      if (ev) ev.preventDefault();
      state.stick.x = 0; state.stick.y = 0;
      knob.style.setProperty('--stick-x', '0px'); knob.style.setProperty('--stick-y', '0px');
      if (pad.hasPointerCapture && pad.hasPointerCapture(ev && ev.pointerId)) pad.releasePointerCapture(ev.pointerId);
    };
    pad.addEventListener('pointerdown', (ev) => { ev.preventDefault(); pad.setPointerCapture(ev.pointerId); moveStick(ev); });
    pad.addEventListener('pointermove', (ev) => { if (pad.hasPointerCapture(ev.pointerId)) { ev.preventDefault(); moveStick(ev); } });
    pad.addEventListener('pointerup', resetStick); pad.addEventListener('pointercancel', resetStick); pad.addEventListener('lostpointercapture', resetStick);
  }
  const rotate = document.getElementById('rotate-button');
  if (rotate) rotate.addEventListener('click', () => {
    const root = document.documentElement;
    if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
    if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
  });
  window.__chappieGameReady = init;
  window.__chappieGameAction = beginAction;
  window.__chappieGameTick = (dt) => animate(Math.min(.05, Math.max(0, Number(dt) || .016)), performance.now());
})();
