import type { Child } from 'hono/jsx';
import type { User } from '../types.ts';
import {
	AdminIcon,
	BellIcon,
	BellOffIcon,
	BellRingIcon,
	CalendarIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	CloseIcon,
	PersonIcon,
} from './icons.tsx';
import { LangProvider, useT } from '../i18n/context.tsx';
import { usePush } from './site.tsx';
import { initials } from './person.ts';
import { logoSvg } from './logo.ts';
import type { HolidayGap } from '../domain/holidays.ts';
import { toLang, type StringKey } from '../i18n/strings.ts';

/** The app's mark in the header, and as the browser-tab icon. Built once. */
const BRAND_MARK = logoSvg();
const FAVICON = `data:image/svg+xml,${encodeURIComponent(BRAND_MARK)}`;

/**
 * Theme switching, inlined into <head> on purpose.
 *
 * The stored choice has to be applied before the first paint, otherwise the
 * page renders in the system theme and then flips — an external script cannot
 * do that without either blocking on a network round trip or flashing. It is
 * small enough that inlining it on every page costs less than the extra
 * request would.
 *
 * Three states: "system" (the default) stamps nothing and lets
 * prefers-color-scheme decide; "light" and "dark" stamp data-theme and win.
 */
/** A static file's address for this build: `/app.js?v=…`. Plain when the build is unknown, as in local development. */
export function asset(path: string, version: string | undefined): string {
	return version ? `${path}?v=${version.slice(0, 8)}` : path;
}

export const THEME_SCRIPT = `(function(){
var KEY='wnl-theme',ORDER=['system','light','dark'],root=document.documentElement;
var S='<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">';
var ICON={
system:S+'<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg>',
light:S+'<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M19 5l-1.5 1.5M6.5 17.5L5 19"/></svg>',
dark:S+'<path d="M20 13.5A8.5 8.5 0 0 1 10.5 4a8.5 8.5 0 1 0 9.5 9.5z"/></svg>'};
var LABEL={system:'System',light:'Light',dark:'Dark'};
function read(){try{var v=localStorage.getItem(KEY);return ORDER.indexOf(v)>-1?v:'system';}catch(e){return 'system';}}
function apply(m){if(m==='light'||m==='dark'){root.setAttribute('data-theme',m);}else{root.removeAttribute('data-theme');}}
root.setAttribute('data-js','1');
apply(read());
document.addEventListener('DOMContentLoaded',function(){
var btn=document.querySelector('[data-theme-toggle]');
if(!btn)return;
function paint(){var m=read();btn.innerHTML=ICON[m];var t='Theme: '+LABEL[m]+'. Click to change.';btn.title=t;btn.setAttribute('aria-label',t);}
paint();
btn.addEventListener('click',function(){
var next=ORDER[(ORDER.indexOf(read())+1)%ORDER.length];
try{localStorage.setItem(KEY,next);}catch(e){}
apply(next);paint();
});
});
})();`;

type Section = 'calendar' | 'me' | 'admin';

interface LayoutProps {
	title: string;
	user: User;
	active: Section;
	version?: string;
	/**
	 * Lets the page own the window's height instead of growing past it. Only
	 * the calendar asks for this: a month that runs off the bottom of the
	 * screen is not a month you can read at a glance.
	 */
	fitViewport?: boolean;
	children?: Child;
}


function sections(user: User): { href: string; label: StringKey; key: Section; Icon: typeof CalendarIcon }[] {
	const items = [
		{ href: '/', label: 'nav.calendar' as const, key: 'calendar' as const, Icon: CalendarIcon },
		{ href: '/me', label: 'nav.me' as const, key: 'me' as const, Icon: PersonIcon },
	];
	return user.is_admin
		? [...items, { href: '/admin', label: 'nav.admin' as const, key: 'admin' as const, Icon: AdminIcon }]
		: items;
}

export function Layout({ title, user, active, version, fitViewport, children }: LayoutProps) {
	const nav = sections(user);
	const lang = toLang(user.lang);

	return (
		<LangProvider value={lang}>
			<LayoutShell
				title={title}
				user={user}
				active={active}
				version={version}
				fitViewport={fitViewport}
				nav={nav}
				lang={lang}
			>
				{children}
			</LayoutShell>
		</LangProvider>
	);
}

/**
 * The page itself, inside the language provider.
 *
 * Split out so `useT` can be called here — a component cannot read a context
 * its own render supplies, only one an ancestor did.
 */
function LayoutShell({
	title,
	user,
	active,
	version,
	fitViewport,
	nav,
	lang,
	children,
}: LayoutProps & { nav: ReturnType<typeof sections>; lang: ReturnType<typeof toLang> }) {
	const t = useT();

	return (
		<html lang={lang}>
			<head>
				<meta charset="utf-8" />
				{/* viewport-fit=cover so the navigation bar can respect the iPhone home indicator */}
				<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
				<meta name="color-scheme" content="light dark" />
				{/* Tints the browser chrome on Android to match the app bar. */}
				<meta name="theme-color" content="#f8f9fb" media="(prefers-color-scheme: light)" />
				<meta name="theme-color" content="#131314" media="(prefers-color-scheme: dark)" />
				<title>{title} · wan-nee-la</title>
				{/* Both carry the build, so a deploy changes their address: a browser
				    still holding last week's script or stylesheet cannot run it
				    against this week's pages. */}
				<link rel="stylesheet" href={asset('/app.css', version)} />
				{/* The mark from logo.ts. The PNG is for browsers that ignore an SVG
				    icon; those that take SVG pick the later, sharper one. Inline
				    as a data: URL, which the CSP's img-src already allows, so the
				    tab icon costs no request behind Access. */}
				<link rel="icon" href="/icon-32.png" sizes="32x32" type="image/png" />
				<link rel="icon" href={FAVICON} type="image/svg+xml" />
				{/* `use-credentials` is not optional here: the manifest is same-origin
				    but behind Cloudflare Access, and without it the browser fetches
				    it anonymously, gets the login redirect, and quietly treats the
				    app as uninstallable — which on iOS means no notifications at
				    all, since only an installed web app may subscribe. */}
				<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />
				<link rel="apple-touch-icon" href="/icon-180.png" />
				{/* Must run before first paint — see THEME_SCRIPT. */}
				<script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
				{/* Enhancement only — every page works with this blocked. */}
				<script src={asset('/app.js', version)} defer></script>
			</head>
			<body class={fitViewport ? 'fit-viewport' : ''}>
				<a class="skip-link" href="#main">{t('nav.skip')}</a>

				{/* M3 small top app bar. The tabs in it are for desktop; on a phone
				    they are hidden and the bottom navigation bar carries the same
				    destinations, within thumb reach. */}
				<header class="topbar">
					<a class="brand" href="/">
						<span class="brand-mark" aria-hidden="true" dangerouslySetInnerHTML={{ __html: BRAND_MARK }} />
						<span class="brand-name">wan-nee-la</span>
					</a>
					<nav class="nav" aria-label={t('nav.sections')}>
						{nav.map(({ href, label, key, Icon }) => (
							<a href={href} class={active === key ? 'on' : ''} aria-current={active === key ? 'page' : undefined}>
								<Icon class="sm" />
								{t(label)}
							</a>
						))}
					</nav>
					<div class="topbar-end">
						<NotificationsBell />
						<button type="button" class="icon-btn theme-toggle" data-theme-toggle aria-label={t('nav.theme')}></button>
							{/* The name is shown beside the avatar on a wide screen and hidden
						    on a phone, so the avatar — not the name — carries the spoken
						    identity. The tooltip is how someone confirms which account
						    they are in, and is what the smoke suite checks the session
						    against. */}
						<span class="account-name" aria-hidden="true">{user.display_name}</span>
						<span class="account" title={user.email}>
							<span aria-hidden="true">{initials(user.display_name)}</span>
							<span class="visually-hidden">{t('nav.signedInAs', { name: user.display_name })}</span>
						</span>
					</div>
				</header>

				<main class="wrap" id="main">
					{active === 'calendar' ? <PushNudge /> : null}
					{children}
				</main>

				<footer class="foot">
					<span>wan-nee-la</span>
					{version ? <span class="mono">{t('foot.build', { version: version.slice(0, 8) })}</span> : null}
				</footer>

				{/* M3 navigation bar — phones only, hidden at the 768px breakpoint. */}
				<nav class="navbar" aria-label={t('nav.sections')}>
					{nav.map(({ href, label, key, Icon }) => (
						<a
							href={href}
							class={`navbar-item ${active === key ? 'on' : ''}`}
							aria-current={active === key ? 'page' : undefined}
						>
							<span class="navbar-icon"><Icon /></span>
							{t(label)}
						</a>
					))}
				</nav>
			</body>
		</html>
	);
}

/**
 * "Next year's holidays look unentered", for admins (see `holidayGap`). On
 * the calendar and the admin overview it links to the importer; on the
 * holidays page it sits above it.
 */
export function HolidaysDueBanner({ gap, link = false }: { gap: HolidayGap; link?: boolean }) {
	const t = useT();
	return (
		<div class="banner holidays-due" role="status">
			<span>{t('admin.holidaysDue', { year: gap.year, have: gap.have })}</span>
			{link ? (
				<span class="banner-action">
					<a class="btn tonal" href={`/admin/holidays?y=${gap.year}`}>{t('admin.holidaysAdd')}</a>
				</span>
			) : null}
		</div>
	);
}

/**
 * The flash banners, and the undo offer that sometimes rides with one.
 *
 * One component rather than the two lines every page used to repeat: the undo
 * button would otherwise have to be added, and kept in step, in five places.
 *
 * The offer is a real form posting to a real route, so it works with scripting
 * off like everything else here. It is deliberately not a link — undoing is a
 * mutation, and a GET that changes data is one prefetch away from firing on its
 * own.
 */
export function FlashBanner({ error, notice, undo }: { error?: string; notice?: string; undo?: string }) {
	const t = useT();
	return (
		<>
			{error ? <div class="banner error">{error}</div> : null}
			{notice ? (
				<div class="banner ok">
					<span>{notice}</span>
					{undo ? (
						<form method="post" action={`/api/v1/leave/${undo}/undo`} class="banner-action">
							<button type="submit" class="btn text">{t('flash.undo')}</button>
						</form>
					) : null}
				</div>
			) : null}
		</>
	);
}

export function YearNav({ basePath, year, minYear, maxYear }: { basePath: string; year: number; minYear: number; maxYear: number }) {
	const t = useT();
	return (
		<div class="year-nav">
			{year > minYear ? (
				<a href={`${basePath}?y=${year - 1}`} class="icon-btn" aria-label={t('nav.year', { year: year - 1 })}>
					<ChevronLeftIcon />
				</a>
			) : (
				<span class="icon-btn disabled" aria-hidden="true"><ChevronLeftIcon /></span>
			)}
			<span class="year-nav-current">{year}</span>
			{year < maxYear ? (
				<a href={`${basePath}?y=${year + 1}`} class="icon-btn" aria-label={t('nav.year', { year: year + 1 })}>
					<ChevronRightIcon />
				</a>
			) : (
				<span class="icon-btn disabled" aria-hidden="true"><ChevronRightIcon /></span>
			)}
		</div>
	);
}

/** Full-page message for the states where there is no session to render a nav for. */
/**
 * Browser notifications, reached from a bell beside the theme toggle on every
 * page. They are a per-browser setting like the theme, not a fact about the
 * reader's leave, so they live with it rather than on /me.
 *
 * Absent when the deployment has no push key. Hidden without JavaScript, since
 * subscribing *is* script: a bell that opened a panel of dead buttons would be
 * worse than no bell. `push.ts` reveals it, picks which icon shows, and fills
 * in the panel — whose state lives in this browser, so the server cannot
 * render it truthfully in advance.
 *
 * The panel is a native popover: Escape, click-outside and focus return come
 * from the browser, the same as the calendar's "+N more".
 */
function NotificationsBell() {
	const t = useT();
	const { key, owner } = usePush();
	if (!key) return null;
	return (
		<>
			<button
				type="button"
				class="icon-btn push-bell"
				popovertarget="push-panel"
				data-push-bell
				data-push-state="off"
				aria-label={t('push.title')}
				title={t('push.title')}
				hidden
			>
				<BellIcon class="push-icon-off" />
				<BellRingIcon class="push-icon-on" />
				<BellOffIcon class="push-icon-blocked" />
			</button>
			<div
				id="push-panel"
				popover="auto"
				class="popup push-panel"
				aria-label={t('push.title')}
				data-push-card
				// The client script paints states this page cannot know in advance —
				// permission denied, subscribed here, a test in flight — so it needs
				// the wording. Handing it over as data keeps every translated string
				// in the catalogue rather than half of them in a bundle.
				data-push-strings={JSON.stringify({
					title: t('push.title'),
					on: t('push.stateOn'),
					off: t('push.stateOff'),
					blocked: t('push.blocked'),
					unsupported: t('push.unsupported'),
					tabOnly: t('push.tabOnly'),
					asking: t('push.asking'),
					sending: t('push.sending'),
					sent: t('push.sent'),
					failed: t('push.failed'),
					refused: t('push.refused'),
					enableFailed: t('push.enableFailed'),
				})}
			>
				<div class="popup-head">
					<h2>{t('push.title')}</h2>
					<button
						type="button"
						class="icon-btn popup-x"
						popovertarget="push-panel"
						popovertargetaction="hide"
						aria-label={t('popup.close')}
					>
						<CloseIcon />
					</button>
				</div>
				<p class="muted">{t('push.help')}</p>
				<p class="push-status" data-push-status aria-live="polite"></p>
				<div class="actions" data-vapid-key={key} data-push-owner={owner}>
					<button type="button" class="btn primary" data-push-enable hidden>
						<BellIcon class="sm" />
						{t('push.on')}
					</button>
					<button type="button" class="btn" data-push-disable hidden>{t('push.off')}</button>
					<button type="button" class="btn text" data-push-test hidden>{t('push.test')}</button>
				</div>
				{/* Shown only on iOS, where a tab cannot subscribe at all. */}
				<p class="muted" data-push-ios hidden>{t('push.ios')}</p>
			</div>
		</>
	);
}

/**
 * A one-line invitation to turn notifications on, on the calendar only.
 *
 * The bell has been in the header since October, and most people never open
 * it — the free channel only works for whoever finds it. Hidden in the markup:
 * whether to show it is this browser's question (does it support push, has it
 * ever been asked, is it already subscribed, was this dismissed), which the
 * client script answers. Shown only to a browser that has never been asked,
 * so turning notifications off, or blocking them, is never second-guessed.
 *
 * On an iPhone in a Safari tab there is nothing to switch on, so it says how
 * to install instead, and "How" opens the bell's panel with the steps.
 */
function PushNudge() {
	const t = useT();
	const { key } = usePush();
	if (!key) return null;
	return (
		<div class="banner nudge" data-push-nudge hidden>
			<BellIcon class="sm" />
			<span data-push-nudge-text data-ios-text={t('push.nudgeIos')}>{t('push.nudge')}</span>
			<span class="banner-action">
				<button type="button" class="btn primary" data-push-nudge-on>{t('push.on')}</button>
				<button type="button" class="btn tonal" popovertarget="push-panel" data-push-nudge-how hidden>{t('push.how')}</button>
				<button type="button" class="btn text" data-push-nudge-later>{t('push.later')}</button>
			</span>
		</div>
	);
}

/**
 * The error card on its own, for a page inside the app: what went wrong, and
 * the way back to the calendar — never a dead end.
 */
export function ErrorCard({ title, detail }: { title: string; detail: string }) {
	const t = useT();
	return (
		<div class="card centered">
			<h1>{title}</h1>
			<p class="muted">{detail}</p>
			<p>
				<a class="btn tonal" href="/">
					{t('err.home')}
				</a>
			</p>
		</div>
	);
}

/**
 * A bare error page, for when there is nobody signed in to show the app to —
 * not signed in, or deactivated. Everything else uses `ErrorCard` inside the
 * layout.
 */
export function ErrorPage({ title, detail }: { title: string; detail: string }) {
	return (
		<html lang="en">
			<head>
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<meta name="color-scheme" content="light dark" />
				<title>{title} · wan-nee-la</title>
				<link rel="stylesheet" href="/app.css" />
				<script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
			</head>
			<body>
				<main class="wrap">
					<div class="card centered">
						<h1>{title}</h1>
						<p class="muted">{detail}</p>
					</div>
				</main>
			</body>
		</html>
	);
}
