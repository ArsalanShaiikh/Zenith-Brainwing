import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { gsap, useGSAP, prefersReducedMotion } from '../Gsapconfig'
import { useVisitor } from '../hooks/useVisitor'
import { fullscreenSupported, requestFullscreen } from '../lib/fullscreen'
import { checkAccess, clearPass, enterEmail, passExpiry, verifyCode } from '../lib/gatePass'
import Logo from './Logo'

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/** How long the personalised welcome holds before it hands over on its own. */
const WELCOME_DWELL = 3000

/** "arsalan  shaikh" → "Arsalan Shaikh". Typed on a tablet by someone who is
 *  about to see their own name set in the wordmark face, so it gets cased. */
const displayName = (raw) =>
  raw
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ')

/**
 * The way in. Three screens on one sheet of paper:
 *   1. full screen — the tool is a walk-in kiosk, so it asks for the whole glass
 *   2. the name    — the only thing we take, and the only thing the sheet needs
 *   3. the welcome — their name in the wordmark face, then it hands over
 *
 * It sits *over* the app rather than in front of it, so the landing mounts and
 * pulls its hundred orbit frames while the visitor is still typing. By the time
 * the paper wipes up, the tower is warm and turns on the first drag.
 *
 * The wipe is this component's, not the landing's: both screens are the same
 * paper carrying the same lockup, so one surface leaves and the tower is behind
 * it. `Landing` reads `gateOpen` and holds its canvas dark until that moment
 * (see the reveal effect there).
 *
 * Access (lib/gatePass.js). Until this device holds a live pass, every
 * screen after full screen is replaced by one asking for an email. An email
 * on the owner's list (otp_gate.allowed_emails) goes straight in for 7 days.
 * Any other email becomes a request: the owner accepts or declines, and on
 * accepting gets a 6-digit code to give the visitor, which opens the site
 * for 2 hours. When a pass runs out mid-visit, this sheet comes back down.
 * A device with a pass never sees any of it. The check runs while the
 * full-screen page is up, so a device that's already in doesn't wait.
 */
const EntryGate = () => {
  const { stage, name, setName, setStage, resumed, savedCount, resetVisitor } = useVisitor()

  const rootRef = useRef(null)
  const panelRef = useRef(null)
  const inputRef = useRef(null)
  const leavingRef = useRef(false)
  const enteringRef = useRef(false)

  const [leaving, setLeaving] = useState(false)
  const [draft, setDraft] = useState(name)
  const [nudge, setNudge] = useState(false)

  // --- Access state. -----------------------------------------------------
  const emailRef = useRef(null)
  const codeRef = useRef(null)
  const resumingRef = useRef(false)
  const [access, setAccess] = useState('checking') // 'checking' | 'granted' | 'locked'
  const [step, setStep] = useState('email') // 'email' | 'code'
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [emailBusy, setEmailBusy] = useState(false)
  const [emailError, setEmailError] = useState('')
  const [note, setNote] = useState('')
  // "Continue as …" pressed on a locked device: once unlocked, carry on
  // straight into the app instead of returning to the question.
  const [resuming, setResuming] = useState(false)

  const locked = access !== 'granted'
  const showing = stage !== 'done' || leaving || locked

  // --- Hand over to the app. ---------------------------------------------
  const finish = useCallback(() => {
    if (leavingRef.current) return
    leavingRef.current = true
    setLeaving(true)

    const root = rootRef.current
    if (!root || prefersReducedMotion()) {
      setStage('done')
      setLeaving(false)
      return
    }

    gsap
      .timeline()
      // The panel goes first, so the lockup is the last thing standing.
      .to(panelRef.current, { autoAlpha: 0, y: -10, duration: 0.32, ease: 'power2.in' })
      // Handing over here, not after the wipe: the landing needs the whole
      // wipe to scale its tower in behind this paper, so the two read as one
      // move. Waiting for the wipe to end would show a cut instead.
      .add(() => setStage('done'))
      .to(root, { clipPath: 'inset(0% 0% 100% 0%)', duration: 1, ease: 'expo.inOut' })
      .add(() => setLeaving(false))
  }, [setStage])

  // --- Access granted (stored pass confirmed, or a listed email). --------
  const grant = useCallback(() => {
    setAccess('granted')
    if (resumingRef.current) finish()
  }, [finish])

  // Ask once per mount (the gate remounts for every new visitor).
  useEffect(() => {
    let alive = true
    checkAccess().then((result) => {
      if (!alive) return
      if (result === 'granted') grant()
      else setAccess('locked')
    })
    return () => {
      alive = false
    }
  }, [grant])

  // Lock again the moment the pass runs out — a 2-hour pass ends mid-visit.
  useEffect(() => {
    if (access !== 'granted') return undefined
    const at = passExpiry()
    if (at === null) return undefined
    const t = setTimeout(
      () => {
        clearPass()
        leavingRef.current = false
        resumingRef.current = false
        setResuming(false)
        setStep('email')
        setCode('')
        setEmailError('')
        setNote('Your access time has ended. Enter your email to ask again.')
        setAccess('locked')
      },
      Math.min(Math.max(at - Date.now(), 0), 2_147_483_647),
    )
    return () => clearTimeout(t)
  }, [access])

  // --- Stage 1 → 2. -------------------------------------------------------
  // The whole sheet is the target, not just the pill: this stands in a sales
  // lounge, and the first thing anyone does is touch the screen. The button
  // still reads as the affordance; the click on it simply arrives here twice
  // (its own handler, then the sheet's), which the latch absorbs.
  const onEnterFullscreen = async () => {
    if (enteringRef.current) return
    enteringRef.current = true
    await requestFullscreen()
    setStage('name')
  }

  // --- After a reload: the same visitor, or a new one? --------------------
  // Both answers ask for full screen first (still inside the tap, which the
  // browser requires). Continuing hands straight back to the app with the
  // name and selection intact; a new visitor clears them and lands on the
  // name. Neither is the sheet-wide tap: on this page the choice matters.
  const onContinue = async (e) => {
    e.stopPropagation()
    if (enteringRef.current) return
    enteringRef.current = true
    resumingRef.current = true
    await requestFullscreen()
    if (access === 'granted') finish()
    else setResuming(true)
  }

  const onNewVisitor = async (e) => {
    e.stopPropagation()
    if (enteringRef.current) return
    enteringRef.current = true
    await requestFullscreen()
    resetVisitor('name')
  }

  const asking = stage === 'fullscreen' && resumed

  // Which panel is up. While locked, the email / code screens stand in for
  // everything after full screen; 'resuming' is the empty beat while a
  // resumed visit hands over after unlocking.
  const showEmailGate = locked && (stage !== 'fullscreen' || resuming)
  const view = showEmailGate
    ? access === 'checking'
      ? 'checking'
      : step
    : resuming
      ? 'resuming'
      : asking
        ? 'asking'
        : stage

  // --- Email: on the list → in; otherwise the owner is asked. -----------
  const submitEmail = async (value) => {
    setEmailBusy(true)
    setEmailError('')
    setNote('')
    const res = await enterEmail(value)
    setEmailBusy(false)
    return res
  }

  const onSubmitEmail = async (e) => {
    e.preventDefault()
    if (emailBusy) return
    const value = email.trim()
    if (!EMAIL_SHAPE.test(value)) {
      setEmailError('Please enter a valid email address.')
      emailRef.current?.focus()
      return
    }
    const res = await submitEmail(value)
    if (res.ok) return grant()
    if (res.requested) {
      setCode('')
      setStep('code')
      return
    }
    setEmailError(res.message)
    emailRef.current?.focus()
  }

  // "Ask again" on the code screen: the owner may have added the email to
  // the list meanwhile (→ straight in); otherwise the request stands.
  const onAskAgain = async () => {
    if (emailBusy) return
    const res = await submitEmail(email.trim())
    if (res.ok) return grant()
    if (res.requested) {
      setNote('The owner has your request. Once they accept, they will give you a code.')
      codeRef.current?.focus()
      return
    }
    setEmailError(res.message)
  }

  const onChangeEmail = () => {
    setEmailError('')
    setNote('')
    setCode('')
    setStep('email')
  }

  const onSubmitCode = async (e) => {
    e.preventDefault()
    if (emailBusy) return
    if (!/^\d{6}$/.test(code)) {
      setEmailError('Enter the 6-digit code.')
      codeRef.current?.focus()
      return
    }
    setEmailBusy(true)
    setEmailError('')
    setNote('')
    const res = await verifyCode(email.trim(), code)
    setEmailBusy(false)
    if (!res.ok) {
      setEmailError(res.message)
      setCode('')
      codeRef.current?.focus()
      return
    }
    grant()
  }

  // --- Stage 2 → 3. -------------------------------------------------------
  const onSubmitName = (e) => {
    e.preventDefault()
    if (displayName(draft).length < 2) {
      setNudge(true)
      inputRef.current?.focus()
      return
    }
    setNudge(false)
    setName(displayName(draft))
    setStage('welcome')
  }

  // The welcome hands over on its own; the button below it is the shortcut,
  // not the only way through.
  useEffect(() => {
    if (stage !== 'welcome' || leaving || locked) return undefined
    const t = setTimeout(finish, WELCOME_DWELL)
    return () => clearTimeout(t)
  }, [stage, leaving, locked, finish])

  // Focus the field once its entrance has cleared, so the caret doesn't ride
  // in on a moving element (and, on a tablet, the keyboard comes up with it).
  useEffect(() => {
    const field = view === 'name' ? inputRef : view === 'email' ? emailRef : view === 'code' ? codeRef : null
    if (!field) return undefined
    const t = setTimeout(() => field.current?.focus(), 420)
    return () => clearTimeout(t)
  }, [view])

  // --- Entrances. ---------------------------------------------------------
  useGSAP(
    () => {
      const panel = panelRef.current
      if (!panel || leavingRef.current) return
      if (prefersReducedMotion()) {
        gsap.set(panel, { autoAlpha: 1, y: 0 })
        return
      }
      gsap.fromTo(
        panel,
        { autoAlpha: 0, y: 16 },
        {
          autoAlpha: 1,
          y: 0,
          duration: 0.7,
          ease: 'zenith',
          delay: view === 'fullscreen' || view === 'asking' ? 0.5 : 0.1,
        },
      )
    },
    { dependencies: [view], scope: rootRef },
  )

  if (!showing) return null

  const pill = [
    'inline-flex items-center justify-center gap-2.5 rounded-full bg-ink px-6 py-3',
    'text-[10px] uppercase tracking-[0.16em] text-paper',
    'transition-colors duration-200 hover:bg-brass-ink',
    'md:px-7 md:py-3.5 md:text-[11px] 3xl:px-9 3xl:py-4 3xl:text-[12px]',
    'touch:py-4',
  ].join(' ')

  return createPortal(
    <div
      ref={rootRef}
      data-entry-gate
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to Runwal Zenith"
      onClick={stage === 'fullscreen' && !asking ? onEnterFullscreen : undefined}
      className={[
        'fixed inset-0 z-200 grid place-content-center place-items-center gap-6 overflow-y-auto bg-paper px-6 text-ink md:gap-7',
        // Phone on its side (≤460px tall): the stacked lockup + form ran the
        // Continue button off the bottom. Side by side, it all fits.
        'stubby:grid-flow-col stubby:gap-10 stubby:py-4',
        stage === 'fullscreen' && !asking ? 'cursor-pointer' : '',
      ].join(' ')}
      style={{ clipPath: 'inset(0% 0% 0% 0%)' }}
    >
      {/* The lockup. Deliberately the same mark, size and position as the
          landing's loader — this paper wipes off to reveal that one, and a
          logo that shifted between the two would give the seam away. */}
      <div className="flex flex-col items-center gap-4 text-center md:gap-5 stubby:gap-2!">
        <Logo reveal delay={0.15} width={200} className="w-33 sm:w-37.5 md:w-42 3xl:w-50 stubby:w-24!" />
        <div className="flex flex-col items-center gap-1">
          <span className="font-fine text-[clamp(38px,min(8vw,11vh),88px)] leading-none tracking-[-0.02em]">
            Zenith
          </span>
          <span className="mt-1 text-[9px] uppercase tracking-[0.2em] text-ink-3 md:text-[10px]">
            Balkum &middot; Thane (W)
          </span>
        </div>
      </div>

      <div ref={panelRef} className="flex w-full max-w-[420px] flex-col items-center opacity-0">
        {view === 'asking' && (
          <div className="flex flex-col items-center gap-4 text-center md:gap-5">
            <div className="flex flex-col items-center gap-1">
              <span className="t-label text-ink-3">Welcome back</span>
              <span className="font-fine text-[clamp(26px,4.5vw,44px)] leading-[1.05] tracking-[-0.02em] text-ink">
                {name}
              </span>
            </div>
            <p className="max-w-[34ch] text-[12px] font-light leading-relaxed text-ink-3 md:text-[13px]">
              {savedCount
                ? `Carry on with ${savedCount} marked, or start fresh for someone new.`
                : 'Carry on with this visit, or start fresh for someone new.'}
            </p>
            {/* Side by side when they fit, stacked when they don't (a long
                first name, or a phone on its side, where height is short
                but a row would be too wide for the panel). */}
            <div className="flex max-w-full flex-col items-center gap-2.5 sm:flex-row sm:flex-wrap sm:justify-center sm:gap-3 stubby:flex-col">
              <button type="button" onClick={onContinue} className={`${pill} max-w-full whitespace-nowrap`}>
                <span className="truncate">Continue as {name.split(' ')[0]}</span>
                <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                  <path d="M4 12h15M13 6l6 6-6 6" />
                </svg>
              </button>
              <button
                type="button"
                onClick={onNewVisitor}
                className={[
                  'inline-flex items-center justify-center gap-2.5 whitespace-nowrap rounded-full border border-ink/25 px-6 py-3',
                  'text-[10px] uppercase tracking-[0.16em] text-ink',
                  'transition-colors duration-200 hover:border-ink hover:bg-ink hover:text-paper',
                  'md:px-7 md:py-3.5 md:text-[11px] 3xl:px-9 3xl:py-4 3xl:text-[12px]',
                  'touch:py-4',
                ].join(' ')}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                  <path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4" />
                </svg>
                New visitor
              </button>
            </div>
            {fullscreenSupported() && (
              <span className="text-[10px] uppercase tracking-[0.16em] text-ink-3/70 md:text-[11px]">
                Either opens full screen
              </span>
            )}
          </div>
        )}

        {view === 'fullscreen' && (
          <div className="flex flex-col items-center gap-4 text-center md:gap-5">
            <p className="max-w-[32ch] text-[12px] font-light leading-relaxed text-ink-3 md:text-[13px]">
              {fullscreenSupported()
                ? 'Zenith is built for the whole screen. Step in, and the tower fills it.'
                : 'Zenith is built for the whole screen. Rotate to landscape for the full tower.'}
            </p>
            <button type="button" onClick={onEnterFullscreen} className={pill}>
              {fullscreenSupported() ? 'Enter Full Screen' : 'Begin'}
              {fullscreenSupported() ? (
                <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                  <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                  <path d="M4 12h15M13 6l6 6-6 6" />
                </svg>
              )}
            </button>
            <span className="text-[10px] uppercase tracking-[0.16em] text-ink-3/70 md:text-[11px]">
              or tap anywhere
            </span>
          </div>
        )}

        {view === 'checking' && (
          <span className="t-label text-center text-ink-3" role="status">
            One moment
          </span>
        )}

        {view === 'email' && (
          <form onSubmit={onSubmitEmail} noValidate className="flex w-full flex-col items-center gap-5 md:gap-6">
            <div className="flex w-full flex-col items-center gap-3">
              <label htmlFor="visitor-email" className="t-label text-center text-ink-3">
                Your email, to enter
              </label>
              <input
                ref={emailRef}
                id="visitor-email"
                name="email"
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value)
                  if (emailError) setEmailError('')
                }}
                placeholder="you@example.com"
                maxLength={254}
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode="email"
                enterKeyHint="go"
                disabled={emailBusy}
                aria-describedby="visitor-email-hint"
                aria-invalid={emailError ? true : undefined}
                className={[
                  'w-full border-b bg-transparent pb-2 text-center outline-none',
                  'font-fine text-[clamp(20px,3.4vw,30px)] leading-[1.15] tracking-[-0.01em] text-ink',
                  'placeholder:font-ui placeholder:text-[15px] placeholder:tracking-[0.02em] placeholder:text-ink-3/55',
                  'transition-colors duration-300 disabled:opacity-60',
                  emailError ? 'border-brass-ink' : 'border-ink/22 focus:border-brass',
                ].join(' ')}
              />
              <p
                id="visitor-email-hint"
                role={emailError ? 'alert' : undefined}
                className={[
                  'max-w-[36ch] text-center text-[11px] font-light leading-relaxed md:text-[12px]',
                  emailError ? 'text-brass-ink' : 'text-ink-3',
                ].join(' ')}
              >
                {emailError || note || 'If your email isn’t on our list yet, we’ll ask the owner for you.'}
              </p>
            </div>

            <button type="submit" disabled={emailBusy} className={`${pill} disabled:opacity-60`}>
              {emailBusy ? 'Checking…' : 'Enter'}
              <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                <path d="M4 12h15M13 6l6 6-6 6" />
              </svg>
            </button>
          </form>
        )}

        {view === 'code' && (
          <form onSubmit={onSubmitCode} noValidate className="flex w-full flex-col items-center gap-5 md:gap-6">
            <div className="flex w-full flex-col items-center gap-3">
              <span className="t-label text-center text-ink-3">Request sent</span>
              <label htmlFor="visitor-code" className="sr-only">
                Access code
              </label>
              <input
                ref={codeRef}
                id="visitor-code"
                name="code"
                type="text"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                  if (emailError) setEmailError('')
                }}
                placeholder="000000"
                maxLength={6}
                autoComplete="one-time-code"
                inputMode="numeric"
                pattern="[0-9]*"
                enterKeyHint="go"
                disabled={emailBusy}
                aria-describedby="visitor-code-hint"
                aria-invalid={emailError ? true : undefined}
                className={[
                  'w-full max-w-[280px] border-b bg-transparent pb-2 pl-[0.3em] text-center outline-none',
                  'font-fine text-[clamp(30px,5vw,44px)] leading-[1.1] tracking-[0.3em] text-ink',
                  'placeholder:text-ink-3/30',
                  'transition-colors duration-300 disabled:opacity-60',
                  emailError ? 'border-brass-ink' : 'border-ink/22 focus:border-brass',
                ].join(' ')}
              />
              <p
                id="visitor-code-hint"
                role={emailError || note ? 'alert' : undefined}
                className={[
                  'max-w-[36ch] text-center text-[11px] font-light leading-relaxed md:text-[12px]',
                  emailError ? 'text-brass-ink' : 'text-ink-3',
                ].join(' ')}
              >
                {emailError ||
                  note ||
                  `We’ve asked the owner about ${email.trim()}. Once they accept, they’ll give you a 6-digit code to enter here.`}
              </p>
            </div>

            <button type="submit" disabled={emailBusy} className={`${pill} disabled:opacity-60`}>
              {emailBusy ? 'Checking…' : 'Unlock'}
              <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                <path d="M4 12h15M13 6l6 6-6 6" />
              </svg>
            </button>

            <div className="flex items-center gap-4 text-[10px] uppercase tracking-[0.16em] text-ink-3/70 md:text-[11px]">
              <button
                type="button"
                onClick={onAskAgain}
                disabled={emailBusy}
                className="transition-colors duration-200 hover:text-ink disabled:opacity-60 touch:py-2"
              >
                Ask again
              </button>
              <span aria-hidden="true">&middot;</span>
              <button
                type="button"
                onClick={onChangeEmail}
                disabled={emailBusy}
                className="transition-colors duration-200 hover:text-ink disabled:opacity-60 touch:py-2"
              >
                Change email
              </button>
            </div>
          </form>
        )}

        {view === 'name' && (
          <form onSubmit={onSubmitName} className="flex w-full flex-col items-center gap-5 md:gap-6">
            <div className="flex w-full flex-col items-center gap-3">
              <label
                htmlFor="visitor-name"
                className="t-label text-center text-ink-3"
              >
                May we have your name
              </label>
              <input
                ref={inputRef}
                id="visitor-name"
                name="name"
                type="text"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value)
                  if (nudge) setNudge(false)
                }}
                placeholder="Your name"
                maxLength={40}
                autoComplete="name"
                autoCapitalize="words"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                aria-describedby={nudge ? 'visitor-name-hint' : undefined}
                className={[
                  'w-full border-b bg-transparent pb-2 text-center outline-none',
                  'font-fine text-[clamp(26px,4.5vw,40px)] leading-[1.1] tracking-[-0.01em] text-ink',
                  'placeholder:font-ui placeholder:text-[15px] placeholder:tracking-[0.02em] placeholder:text-ink-3/55',
                  'transition-colors duration-300',
                  nudge ? 'border-brass-ink' : 'border-ink/22 focus:border-brass',
                ].join(' ')}
              />
              <p
                id="visitor-name-hint"
                role={nudge ? 'alert' : undefined}
                className={[
                  'text-[11px] font-light transition-opacity duration-300 md:text-[12px]',
                  nudge ? 'text-brass-ink opacity-100' : 'text-ink-3 opacity-100',
                ].join(' ')}
              >
                {nudge
                  ? 'A name, so we can put it on your sheet.'
                  : 'We print it on the selection you take home.'}
              </p>
            </div>

            <button type="submit" className={pill}>
              Continue
              <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                <path d="M4 12h15M13 6l6 6-6 6" />
              </svg>
            </button>
          </form>
        )}

        {view === 'welcome' && (
          <div className="flex flex-col items-center gap-4 text-center md:gap-5">
            <div className="flex flex-col items-center gap-1">
              <span className="t-label text-ink-3">Welcome</span>
              <span className="font-fine text-[clamp(30px,5.5vw,56px)] leading-[1.05] tracking-[-0.02em] text-ink">
                {name}
              </span>
            </div>
            <p className="max-w-[34ch] text-[12px] font-light leading-relaxed text-ink-3 md:text-[13px]">
              Mark what you like as you go. We&rsquo;ll gather it into a sheet you can
              take with you.
            </p>
            <button type="button" onClick={finish} className={pill}>
              Enter
              <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.6]">
                <path d="M4 12h15M13 6l6 6-6 6" />
              </svg>
            </button>
          </div>
        )}
      </div>

      {/* The same brass hairline the loader finishes on, so the seam between
          the two sheets of paper has nothing to show. */}
      <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-px bg-brass" />
    </div>,
    document.body,
  )
}

export default EntryGate
