import * as THREE from '/assets/vendor/three/three.module.js';
import gsap from '/assets/vendor/gsap/index.js';
import { ScrollTrigger } from '/assets/vendor/gsap/ScrollTrigger.js';
import Lenis from '/assets/vendor/lenis/lenis.mjs';

gsap.registerPlugin(ScrollTrigger);

const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ========================================================================
// Error Message Variants Palette
// ========================================================================
const ERROR_VARIANTS = [
  { name: 'shake', class: 'variant-shake', weight: 2 },
  { name: 'glitch', class: 'variant-glitch', weight: 2 },
  { name: 'bounce', class: 'variant-bounce', weight: 1 },
  { name: 'pulse', class: 'variant-pulse', weight: 1 },
];

function pickErrorVariant() {
  const total = ERROR_VARIANTS.reduce((sum, v) => sum + v.weight, 0);
  let r = Math.random() * total;
  for (const v of ERROR_VARIANTS) {
    r -= v.weight;
    if (r <= 0) return v.class;
  }
  return 'variant-shake';
}

const ERROR_MESSAGES = [
  'Access denied. The cipher does not match.',
  'Authentication failed. Invalid credentials.',
  'Password rejected. Try a different sequence.',
  'Key mismatch. The lock remains sealed.',
  'Authorization error. Credentials not recognized.',
  'Security breach detected. Access revoked.',
  'Wrong passphrase. The gateway stays closed.',
  'Invalid token. Session cannot be established.',
];

function pickErrorMessage() {
  return ERROR_MESSAGES[Math.floor(Math.random() * ERROR_MESSAGES.length)];
}

// ========================================================================
// AdminApp Class
// ========================================================================
class AdminApp {
  constructor() {
    this.canvas = document.getElementById('webgl-canvas');
    this.loginScreen = document.getElementById('login-screen');
    this.dashboard = document.getElementById('dashboard');
    this.loadingScreen = document.getElementById('loading-screen');
    this.loadingText = document.getElementById('loading-text');
    this.loadingBar = document.getElementById('loading-bar');
    this.loginForm = document.getElementById('login-form');
    this.passwordInput = document.getElementById('admin-password');
    this.passwordShell = document.getElementById('password-shell');
    this.strengthBar = this.passwordShell?.querySelector('.strength-bar');
    this.strengthText = this.passwordShell?.querySelector('.strength-text');
    this.loginButton = document.getElementById('login-button');
    this.loginError = document.getElementById('login-error');
    this.pairForm = document.getElementById('pair-form');
    this.pairButton = document.getElementById('pair-button');
    this.pairMessage = document.getElementById('pair-message');
    this.pairCodeCard = document.getElementById('pair-code-card');
    this.qrImage = document.getElementById('qr-image');
    this.qrPlaceholder = document.getElementById('qr-placeholder');
    this.qrFrame = document.getElementById('qr-frame');
    this.connectionBanner = document.getElementById('connection-banner');
    this.connectionPill = document.getElementById('connection-pill');
    this.stateOrb = document.getElementById('state-orb');
    this.stateLabel = document.getElementById('state-label');
    this.refreshButton = document.getElementById('refresh-button');
    this.togglePasswordBtn = document.getElementById('toggle-password');
    this.phoneShell = document.getElementById('phone-shell');

    // Liquid glass cursor
    this.glassCursor = document.getElementById('glass-cursor');
    this.cursorVisible = true;

    this.timers = { qr: null, pairing: null };
    this.pollTimer = null;
    this.polling = false;
    this.authenticated = false;
    this.lastPairingCode = '';
    this.lastStatusKind = 'wait';
    this.dashboardAnimated = false;
    this.loadingProgress = 0;

    this.three = {
      scene: null,
      camera: null,
      renderer: null,
      wireframe: null,
      points: null,
      basePositions: null,
      pointer: { x: 0, y: 0, targetX: 0, targetY: 0 },
      targetColor: new THREE.Color(0x1de9d6),
      currentColor: new THREE.Color(0x1de9d6),
      rafId: null,
      time: 0
    };
    this.lenis = null;

    this.init();
  }

  async init() {
    this.bindEvents();
    this.initGlassCursor();
    this.initThreeJS();
    this.initLenis();
    this.startLoadingSequence();
    await this.checkSession();
  }

  // ========================================================================
  // Liquid Glass Cursor
  // ========================================================================
  initGlassCursor() {
    if (prefersReducedMotion || window.matchMedia('(pointer: coarse)').matches) {
      this.glassCursor.classList.add('hidden');
      return;
    }

    let mouseX = 0, mouseY = 0;
    let currentX = 0, currentY = 0;

    document.addEventListener('pointermove', (e) => {
      mouseX = e.clientX;
      mouseY = e.clientY;
    }, { passive: true });

    const animateCursor = () => {
      currentX += (mouseX - currentX) * 0.18;
      currentY += (mouseY - currentY) * 0.18;
      this.glassCursor.style.transform = `translate(${currentX - 24}px, ${currentY - 24}px)`;
      requestAnimationFrame(animateCursor);
    };
    animateCursor();

    // Interacting state for cursor
    const interactiveElements = 'a, button, input, .panel[data-3d-card], .qr-frame, .pair-code-card, .icon-button';
    document.addEventListener('pointerover', (e) => {
      if (e.target.closest(interactiveElements)) {
        this.glassCursor.classList.add('interacting', 'expanded');
      }
    });
    document.addEventListener('pointerout', (e) => {
      if (!e.target.closest(interactiveElements)) {
        this.glassCursor.classList.remove('interacting', 'expanded');
      }
    });

    // Hide cursor when leaving window
    document.addEventListener('pointerleave', () => this.glassCursor.classList.add('hidden'));
    document.addEventListener('pointerenter', () => this.glassCursor.classList.remove('hidden'));
  }

  // ========================================================================
  // Three.js Topographic Signal Field
  // ========================================================================
  initThreeJS() {
    if (prefersReducedMotion || !this.canvas) {
      if (this.canvas) this.canvas.style.display = 'none';
      return;
    }

    try {
      const scene = new THREE.Scene();
      scene.fog = new THREE.FogExp2(0x05070a, 0.022);

      const camera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 0.1, 200);
      camera.position.set(0, 12, 34);
      camera.lookAt(0, -2, 0);

      const renderer = new THREE.WebGLRenderer({
        canvas: this.canvas,
        alpha: true,
        antialias: true,
        powerPreference: 'high-performance'
      });
      renderer.setSize(window.innerWidth, window.innerHeight);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setClearColor(0x05070a, 1);

      const segmentsX = window.innerWidth < 768 ? 36 : 58;
      const segmentsY = window.innerWidth < 768 ? 24 : 38;
      const planeGeometry = new THREE.PlaneGeometry(88, 56, segmentsX, segmentsY);
      planeGeometry.rotateX(-Math.PI * 0.44);

      const posAttr = planeGeometry.attributes.position;
      const basePositions = new Float32Array(posAttr.array.length);
      basePositions.set(posAttr.array);

      const wireMaterial = new THREE.MeshBasicMaterial({
        color: 0x1de9d6,
        wireframe: true,
        transparent: true,
        opacity: 0.11
      });
      const wireframe = new THREE.Mesh(planeGeometry, wireMaterial);
      wireframe.position.y = -6;
      scene.add(wireframe);

      const pointMaterial = new THREE.PointsMaterial({
        color: 0x8b7cff,
        size: 0.16,
        transparent: true,
        opacity: 0.35,
        sizeAttenuation: true
      });
      const points = new THREE.Points(planeGeometry, pointMaterial);
      points.position.y = -5.92;
      scene.add(points);

      this.three.scene = scene;
      this.three.camera = camera;
      this.three.renderer = renderer;
      this.three.wireframe = wireframe;
      this.three.points = points;
      this.three.basePositions = basePositions;

      window.addEventListener('resize', () => this.onResize());
      window.addEventListener('pointermove', (event) => {
        this.three.pointer.targetX = (event.clientX / window.innerWidth - 0.5) * 2;
        this.three.pointer.targetY = (event.clientY / window.innerHeight - 0.5) * 2;
      }, { passive: true });

      document.addEventListener('visibilitychange', () => {
        if (document.hidden && this.three.rafId) {
          cancelAnimationFrame(this.three.rafId);
          this.three.rafId = null;
        } else if (!document.hidden && !this.three.rafId) {
          this.animateThreeJS();
        }
      });

      this.animateThreeJS();
    } catch (error) {
      this.canvas.style.display = 'none';
    }
  }

  onResize() {
    const { camera, renderer } = this.three;
    if (!camera || !renderer) return;
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  }

  animateThreeJS() {
    if (prefersReducedMotion || document.hidden) return;
    const { scene, camera, renderer, wireframe, basePositions, pointer } = this.three;
    if (!scene || !camera || !renderer || !wireframe || !basePositions) return;

    this.three.time += 0.012;
    const t = this.three.time;

    pointer.x += (pointer.targetX - pointer.x) * 0.05;
    pointer.y += (pointer.targetY - pointer.y) * 0.05;

    const posAttr = wireframe.geometry.attributes.position;
    const arr = posAttr.array;
    for (let i = 0; i < arr.length; i += 3) {
      const x = basePositions[i];
      const z = basePositions[i + 2];
      const waveA = Math.sin(x * 0.14 + t) * Math.cos(z * 0.16 + t * 0.8) * 1.45;
      const waveB = Math.sin((x + z) * 0.09 - t * 0.7) * 0.65;
      arr[i + 1] = basePositions[i + 1] + waveA + waveB;
    }
    posAttr.needsUpdate = true;

    this.three.currentColor.lerp(this.three.targetColor, 0.04);
    wireframe.material.color.copy(this.three.currentColor);

    camera.position.x = pointer.x * 2.8;
    camera.position.y = 12 - pointer.y * 1.4;
    camera.lookAt(0, -2.5, 0);

    renderer.render(scene, camera);
    this.three.rafId = requestAnimationFrame(() => this.animateThreeJS());
  }

  // ========================================================================
  // Lenis Smooth Scroll & GSAP
  // ========================================================================
  initLenis() {
    if (prefersReducedMotion) return;

    this.lenis = new Lenis({
      duration: 1.15,
      easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
      smoothWheel: true,
      touchMultiplier: 1.5
    });

    this.lenis.on('scroll', ScrollTrigger.update);
    gsap.ticker.add((time) => {
      this.lenis?.raf(time * 1000);
    });
    gsap.ticker.lagSmoothing(0);
  }

  // ========================================================================
  // Loading Sequence
  // ========================================================================
  startLoadingSequence() {
    const steps = [
      { text: 'Initializing connection layer…', progress: 15 },
      { text: 'Loading cryptographic primitives…', progress: 30 },
      { text: 'Establishing secure channel…', progress: 50 },
      { text: 'Verifying session integrity…', progress: 70 },
      { text: 'Handshake complete. Ready.', progress: 100 },
    ];

    let stepIndex = 0;

    const runStep = () => {
      if (stepIndex >= steps.length) {
        this.finishLoading();
        return;
      }

      const step = steps[stepIndex];
      this.loadingText.textContent = step.text;
      gsap.to(this.loadingBar, {
        width: `${step.progress}%`,
        duration: 0.6,
        ease: 'power2.out',
        onComplete: () => {
          stepIndex++;
          setTimeout(runStep, stepIndex === steps.length - 1 ? 300 : 150);
        }
      });
    };

    runStep();
  }

  finishLoading() {
    this.loadingScreen.classList.add('complete');
    setTimeout(() => {
      this.loadingScreen.style.display = 'none';
      this.animateLoginEntrance();
    }, 600);
  }

  animateLoginEntrance() {
    if (prefersReducedMotion) return;
    gsap.from('.login-card', {
      opacity: 0,
      y: 22,
      duration: 0.8,
      ease: 'power3.out',
      clearProps: 'opacity,transform'
    });
    gsap.from('.login-form-wrap > *', {
      opacity: 0,
      y: 12,
      duration: 0.55,
      stagger: 0.06,
      delay: 0.12,
      ease: 'power2.out',
      clearProps: 'opacity,transform'
    });
  }

  animateDashboardEntrance() {
    if (prefersReducedMotion || this.dashboardAnimated) return;
    this.dashboardAnimated = true;

    gsap.from('.welcome-row, .connection-banner, .connection-grid .panel', {
      opacity: 0,
      y: 18,
      duration: 0.55,
      stagger: 0.07,
      ease: 'power3.out',
      clearProps: 'opacity,transform'
    });

    gsap.from('.bottom-grid .panel', {
      opacity: 0,
      y: 20,
      duration: 0.55,
      stagger: 0.1,
      ease: 'power2.out',
      clearProps: 'opacity,transform',
      scrollTrigger: {
        trigger: '.bottom-grid',
        start: 'top 92%',
        once: true
      }
    });

    ScrollTrigger.refresh();
  }

  // ========================================================================
  // Events & API
  // ========================================================================
  bindEvents() {
    this.loginForm.addEventListener('submit', (e) => this.handleLogin(e));
    this.togglePasswordBtn.addEventListener('click', () => this.togglePassword());
    this.pairForm.addEventListener('submit', (e) => this.handlePair(e));
    this.refreshButton.addEventListener('click', () => this.handleRefresh());
    document.getElementById('logout-button').addEventListener('click', () => this.handleLogout());

    // QR frame click to expand
    this.qrFrame.addEventListener('click', () => this.toggleQrExpand());

    // 3D card hover effects
    document.querySelectorAll('.panel[data-3d-card]').forEach((card) => {
      card.addEventListener('mousemove', (e) => this.handle3DHover(e, card));
      card.addEventListener('mouseleave', () => this.reset3DCard(card));
    });

    // Pair code card click
    this.pairCodeCard.addEventListener('click', () => this.pairCodeCard.classList.toggle('flipped'));

    // Password input with strength
    this.passwordInput.addEventListener('input', () => this.updatePasswordStrength());
    this.passwordInput.addEventListener('focus', () => this.passwordShell.classList.add('focused'));
    this.passwordInput.addEventListener('blur', () => this.passwordShell.classList.remove('focused'));

    // Phone input
    const phoneInput = document.getElementById('phone-number');
    phoneInput.addEventListener('focus', () => this.phoneShell.classList.add('focused'));
    phoneInput.addEventListener('blur', () => this.phoneShell.classList.remove('focused'));
  }

  async api(url, options = {}) {
    const response = await fetch(url, {
      cache: 'no-store',
      credentials: 'same-origin',
      ...options,
      headers: { ...(options.headers || {}) }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `Request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async checkSession() {
    try {
      const session = await this.api('/api/session');
      if (!session.configured) {
        this.showLogin('Admin login is unavailable. Configure SETUP_PASSWORD with at least 16 characters.');
      } else if (session.authenticated) {
        this.showDashboard();
        this.startPolling();
      } else {
        this.showLogin();
      }
    } catch (error) {
      this.showLogin(error.message || 'Could not reach the bot server.');
    }
  }

  showLogin(message = '', success = false) {
    this.authenticated = false;
    this.dashboardAnimated = false;
    if (this.pollTimer) window.clearInterval(this.pollTimer);
    this.dashboard.classList.add('hidden');
    this.loginScreen.classList.remove('hidden');
    this.loginScreen.hidden = false;
    this.loginError.textContent = message;
    this.loginError.classList.toggle('visible', Boolean(message));
    this.loginError.classList.toggle('success', success);
    this.three.targetColor.setHex(0x1de9d6);
    this.lenis?.resize();
    this.passwordInput.focus();
  }

  showDashboard() {
    this.authenticated = true;
    this.loginScreen.classList.add('hidden');
    this.loginScreen.hidden = true;
    this.dashboard.classList.remove('hidden');
    this.loginError.textContent = '';
    this.loginError.classList.remove('visible', 'success');
    this.lenis?.resize();
    this.animateDashboardEntrance();
  }

  togglePassword() {
    const showing = this.passwordInput.type === 'text';
    this.passwordInput.type = showing ? 'password' : 'text';
    this.togglePasswordBtn.querySelector('.btn-text').textContent = showing ? 'SHOW' : 'HIDE';
    this.togglePasswordBtn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    this.togglePasswordBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
  }

  updatePasswordStrength() {
    const value = this.passwordInput.value;
    if (!this.strengthBar || !this.strengthText) return;

    let strength = 0;
    let label = '';
    let color = '';

    if (value.length >= 16) strength = 1;
    if (value.length >= 24) strength = 2;
    if (/[A-Z]/.test(value)) strength = Math.max(strength, 2);
    if (/[0-9]/.test(value)) strength = Math.max(strength, 2);
    if (/[^A-Za-z0-9]/.test(value)) strength = 3;

    switch (strength) {
      case 0:
      case 1: label = 'WEAK'; color = 'var(--danger)'; break;
      case 2: label = 'FAIR'; color = 'var(--amber)'; break;
      case 3: label = 'STRONG'; color = 'var(--cyan)'; break;
    }

    this.strengthBar.style.setProperty('--strength-color', color);
    this.strengthBar.querySelector('::after') || (this.strengthBar.style.width = `${(strength / 3) * 100}%`);
    this.strengthBar.style.width = `${(strength / 3) * 100}%`;
    this.strengthText.textContent = label;
    this.strengthText.style.color = color;
    this.strengthBar.parentElement.classList.add('visible');
  }

  formatUptime(seconds) {
    const value = Math.max(0, Math.floor(Number(seconds) || 0));
    const days = Math.floor(value / 86400);
    const hours = Math.floor((value % 86400) / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    if (days) return `${days}d ${hours}h`;
    if (hours) return `${hours}h ${minutes}m`;
    return `${minutes}m ${value % 60}s`;
  }

  formatCountdown(seconds) {
    const remaining = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
  }

  setConnectionState(kind, title, detail) {
    this.connectionBanner.className = `connection-banner state-${kind}`;
    document.getElementById('banner-title').textContent = title;
    document.getElementById('banner-detail').textContent = detail;
    this.connectionPill.classList.toggle('is-online', kind === 'online');
    this.connectionPill.classList.toggle('is-error', kind === 'error');
    this.connectionPill.querySelector('span').textContent = kind === 'online' ? 'ONLINE' : kind === 'error' ? 'OFFLINE' : 'WAITING';
    this.stateOrb.classList.toggle('is-online', kind === 'online');
    this.stateOrb.classList.toggle('is-error', kind === 'error');
    this.stateLabel.textContent = kind === 'online' ? 'Connected' : kind === 'error' ? 'Disconnected' : 'Waiting';

    if (this.lastStatusKind !== kind) {
      this.lastStatusKind = kind;
      if (kind === 'online') this.three.targetColor.setHex(0x1de9d6);
      else if (kind === 'error') this.three.targetColor.setHex(0xff4d6a);
      else this.three.targetColor.setHex(0x8b7cff);
    }
  }

  renderStatus(data) {
    const linked = Boolean(data.linked);
    const connected = Boolean(data.connected);
    const pairing = data.pairing && data.pairing.code ? data.pairing : null;

    if (linked && connected) {
      this.setConnectionState('online', 'BOT CONNECTED', 'WhatsApp is linked and the bot is online.');
    } else if (pairing) {
      this.setConnectionState('wait', 'PAIRING CODE READY', 'Enter the one-time code in WhatsApp to finish linking.');
    } else if (data.qr) {
      this.setConnectionState('wait', 'QR CODE READY', 'Scan the current QR code using Linked devices in WhatsApp.');
    } else if (connected) {
      this.setConnectionState('wait', 'SOCKET CONNECTED', 'Waiting for WhatsApp to issue a fresh linking code.');
    } else {
      this.setConnectionState('error', 'WAITING FOR CONNECTION', data.status || 'The bot is reconnecting or starting up.');
    }

    const qrAvailable = Boolean(data.qr) && !linked;
    this.qrImage.classList.toggle('hidden', !qrAvailable);
    this.qrPlaceholder.classList.toggle('hidden', qrAvailable);
    if (qrAvailable && this.qrImage.getAttribute('src') !== data.qr) {
      this.qrImage.setAttribute('src', data.qr);
      if (!prefersReducedMotion) {
        this.qrImage.classList.add('visible');
        gsap.fromTo(this.qrImage, { opacity: 0.4, scale: 0.96 }, { opacity: 1, scale: 1, duration: 0.35, ease: 'power2.out' });
      }
    }

    document.getElementById('qr-caption').textContent = linked
      ? 'QR linking is no longer needed.'
      : qrAvailable
        ? `Code generated ${Number.isFinite(data.qrAgeSeconds) ? `${data.qrAgeSeconds}s ago` : 'just now'}. Scan the code currently shown.`
        : 'QR codes refresh automatically when available.';

    this.timers.qr = Number.isFinite(data.qrRefreshSeconds) && !linked ? data.qrRefreshSeconds : null;

    this.pairCodeCard.classList.toggle('hidden', !pairing || linked);
    if (pairing && !linked) {
      document.getElementById('pair-code').textContent = pairing.code;
      document.getElementById('pair-code-countdown').textContent = `Expires in ${pairing.expiresInSeconds || 0}s`;
      this.timers.pairing = Number(pairing.expiresInSeconds) || 0;

      const progressBar = this.pairCodeCard.querySelector('.pair-code-progress span');
      if (progressBar && this.lastPairingCode !== pairing.code) {
        this.lastPairingCode = pairing.code;
        if (!prefersReducedMotion) {
          this.pairCodeCard.classList.add('visible');
          gsap.fromTo(this.pairCodeCard, { opacity: 0, y: 10 }, { opacity: 1, y: 0, duration: 0.35, ease: 'power2.out' });
        }
        gsap.killTweensOf(progressBar);
        gsap.fromTo(
          progressBar,
          { scaleX: Math.max(0, Math.min(1, this.timers.pairing / 180)) },
          { scaleX: 0, duration: this.timers.pairing, ease: 'none' }
        );
      }
    } else {
      this.timers.pairing = null;
      this.lastPairingCode = '';
    }

    document.getElementById('session-tag').textContent = data.sessionReady ? 'SESSION STORED' : 'NO SESSION';
    document.getElementById('bot-number').textContent = linked && data.botNumber ? `+${data.botNumber}` : 'Not linked';
    document.getElementById('session-detail').textContent = data.sessionReady
      ? 'Session credential is stored. This page never displays it.'
      : 'Link a device to create a saved session.';
    document.getElementById('uptime-value').textContent = this.formatUptime(data.uptimeSeconds);
    document.getElementById('reconnect-value').textContent = String(data.reconnects ?? '—');
    document.getElementById('auth-value').textContent = String(data.authMethod || 'Not linked').replace(/-/g, ' ');
    document.getElementById('status-value').textContent = data.status || 'Unknown';
    document.getElementById('disconnect-value').textContent = data.lastDisconnectReason || 'None';

    const memory = Number(data.memoryMb);
    const memoryLimit = Number(data.memoryLimitMb);
    const memoryPercent = memoryLimit > 0 && Number.isFinite(memory) ? Math.min(100, Math.round((memory / memoryLimit) * 100)) : 0;
    document.getElementById('memory-value').textContent = Number.isFinite(memory) && memoryLimit > 0
      ? `${memory} / ${memoryLimit} MB · ${memoryPercent}%`
      : 'Unavailable';

    const memoryFill = document.getElementById('memory-fill');
    gsap.to(memoryFill, { width: `${memoryPercent}%`, duration: prefersReducedMotion ? 0 : 0.6, ease: 'power2.out' });
    memoryFill.parentElement?.setAttribute('aria-valuenow', String(memoryPercent));

    document.getElementById('last-updated').textContent = `UPDATED ${new Date().toLocaleTimeString()}`;
    document.getElementById('qr-countdown').textContent = this.timers.qr === null ? '--:--' : this.formatCountdown(this.timers.qr);
  }

  async pollStatus() {
    if (!this.authenticated || this.polling) return;
    this.polling = true;
    try {
      this.renderStatus(await this.api('/api/status'));
    } catch (error) {
      if (error.status === 401) {
        this.showLogin('Your admin session expired. Sign in again to continue.');
      } else {
        this.setConnectionState('error', 'STATUS UNAVAILABLE', error.message);
      }
    } finally {
      this.polling = false;
    }
  }

  startPolling() {
    if (this.pollTimer) window.clearInterval(this.pollTimer);
    this.pollStatus();
    this.pollTimer = window.setInterval(() => this.pollStatus(), 3000);
  }

  // ========================================================================
  // 3D Card Interactions
  // ========================================================================
  handle3DHover(e, card) {
    if (prefersReducedMotion) return;
    const rect = card.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const deltaX = (e.clientX - centerX) / (rect.width / 2);
    const deltaY = (e.clientY - centerY) / (rect.height / 2);
    const maxRotate = 8; // degrees
    card.style.setProperty('--rotate-x', `${-deltaY * maxRotate}deg`);
    card.style.setProperty('--rotate-y', `${deltaX * maxRotate}deg`);
  }

  reset3DCard(card) {
    if (prefersReducedMotion) return;
    gsap.to(card, {
      '--rotate-x': '0deg',
      '--rotate-y': '0deg',
      duration: 0.5,
      ease: 'elastic.out(1, 0.5)'
    });
  }

  toggleQrExpand() {
    if (this.qrImage.classList.contains('hidden')) return;
    this.qrFrame.classList.toggle('expanded');
    if (this.qrFrame.classList.contains('expanded')) {
      gsap.fromTo(this.qrImage,
        { scale: 1 },
        { scale: 1.02, duration: 0.4, ease: 'power2.out' }
      );
    }
  }

  // ========================================================================
  // Auth & Login
  // ========================================================================
  shakeElement(el) {
    if (prefersReducedMotion || !el) return;
    gsap.fromTo(el, { x: -8 }, { x: 0, duration: 0.4, ease: 'elastic.out(1, 0.35)' });
  }

  showAnimatedError(message) {
    const variant = pickErrorVariant();
    this.loginError.textContent = message || pickErrorMessage();
    this.loginError.className = `form-message error-message visible ${variant}`;
    this.loginError.querySelector?.('.error-text')?.remove(); // remove if exists
    // Ensure error message structure
    if (!this.loginError.querySelector('.error-icon')) {
      this.loginError.innerHTML = `
        <span class="error-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="16"></line><line x1="8" y1="12" x2="16" y2="12"></line></svg>
        </span>
        <span class="error-text">${this.loginError.textContent}</span>
      `;
    }
    this.shakeElement(this.passwordShell);
  }

  async handleLogin(event) {
    event.preventDefault();
    this.loginError.textContent = '';
    this.loginError.className = 'form-message error-message';

    if (!this.passwordInput.value || this.passwordInput.value.length < 16) {
      this.showAnimatedError('Password must be at least 16 characters.');
      this.passwordInput.focus();
      return;
    }

    this.loginButton.classList.add('loading');
    this.loginButton.disabled = true;

    try {
      await this.api('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: this.passwordInput.value })
      });
      this.passwordInput.value = '';
      this.strengthBar.style.width = '0%';
      this.strengthText.textContent = '';
      this.strengthBar.parentElement.classList.remove('visible');
      this.showDashboard();
      this.startPolling();
    } catch (error) {
      this.showAnimatedError(error.message);
    } finally {
      this.loginButton.classList.remove('loading');
      this.loginButton.disabled = false;
    }
  }

  async handlePair(event) {
    event.preventDefault();
    this.pairMessage.textContent = '';
    this.pairMessage.className = 'form-message';

    const phoneInput = document.getElementById('phone-number');
    const phoneNumber = phoneInput.value.replace(/\D/g, '');

    if (!phoneNumber || phoneNumber.length < 8 || phoneNumber.length > 15) {
      this.pairMessage.textContent = 'Enter a valid phone number (8–15 digits with country code).';
      this.pairMessage.classList.add('visible');
      phoneInput.focus();
      this.shakeElement(this.phoneShell);
      return;
    }

    this.pairButton.classList.add('loading');
    this.pairButton.disabled = true;

    try {
      const result = await this.api('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phoneNumber })
      });
      document.getElementById('pair-code').textContent = result.code;
      document.getElementById('pair-code-countdown').textContent = `Expires in ${result.expiresInSeconds || 120}s`;
      this.pairCodeCard.classList.remove('hidden');
      if (!prefersReducedMotion) this.pairCodeCard.classList.add('visible');
      this.pairMessage.textContent = '⚡ Pairing code generated! Enter it in WhatsApp: Linked devices → Link with phone number.';
      this.pairMessage.classList.add('visible', 'success');
      this.timers.pairing = Number(result.expiresInSeconds) || 120;
      await this.pollStatus();
    } catch (error) {
      this.pairMessage.textContent = error.message;
      this.pairMessage.classList.add('visible');
    } finally {
      this.pairButton.classList.remove('loading');
      this.pairButton.disabled = false;
    }
  }

  async handleRefresh() {
    this.refreshButton.classList.add('loading');
    this.refreshButton.disabled = true;

    try {
      const result = await this.api('/api/refresh', { method: 'POST' });
      this.pairMessage.textContent = result.message || 'Requesting a fresh QR code…';
      this.pairMessage.classList.remove('success');
      this.pairMessage.classList.add('visible');
      window.setTimeout(() => this.pollStatus(), 1800);
    } catch (error) {
      this.pairMessage.textContent = error.message;
      this.pairMessage.classList.add('visible');
    } finally {
      window.setTimeout(() => {
        this.refreshButton.classList.remove('loading');
        this.refreshButton.disabled = false;
      }, 1200);
    }
  }

  async handleLogout() {
    try {
      await this.api('/api/logout', { method: 'POST' });
    } catch (error) {
      this.loginError.textContent = error.message;
    }
    this.showLogin('You have been signed out.', true);
  }

  updateTimers() {
    if (this.timers.qr !== null) {
      this.timers.qr = Math.max(0, this.timers.qr - 1);
      document.getElementById('qr-countdown').textContent = this.timers.qr > 0 ? this.formatCountdown(this.timers.qr) : 'REFRESHING';
    }
    if (this.timers.pairing !== null) {
      this.timers.pairing = Math.max(0, this.timers.pairing - 1);
      const countdownEl = document.getElementById('pair-code-countdown');
      if (countdownEl) {
        countdownEl.textContent = this.timers.pairing > 0
          ? `Expires in ${this.timers.pairing}s`
          : 'Code expired — request another';
      }
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.adminApp = new AdminApp();
  setInterval(() => window.adminApp?.updateTimers(), 1000);
});