"use client";

import Link from "next/link";
import { Spinner } from "@/components/ui/spinner";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useId, useState, useTransition } from "react";
import {
  IconBook2,
  IconBug,
  IconBuilding,
  IconCheck,
  IconHelp,
  IconKeyboard,
  IconLogin,
  IconLogout,
  IconMessage,
  IconPlus,
  IconSelector,
  IconSettings,
  IconSunMoon,
  IconUser,
} from "@/components/icons";
import { toast } from "sonner";
import type { Feature } from "@/lib/limits";
import { BrandMark, ThemeItems, useBrand } from "@/components/brand";
import { send } from "@/components/collections";
import { ExternalLink } from "@/components/external-link";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { SidebarMenuButton, useSidebar } from "@/components/ui/sidebar";
import { can } from "@/lib/permissions";
import { roleName, type Scope } from "@/lib/scopes";
import { useKept } from "@/lib/motion";
import { DOCS_URL, PROJECT_URL } from "@/lib/branding";

type Ref = { id: string; slug: string; name: string };
export type ProjectRef = Ref & { organization: Ref };

/** GET /api/v1/me: who is looking, where, and what they may do there. */
export type Me = {
  user: { id: string; name: string; email: string } | null;
  key: boolean;
  actor: string;
  project: ProjectRef;
  scope: Scope | null;
  orgScope: Scope | null;
  narrowed: boolean;
  /** The organization can send email now. */
  email: boolean;
  narrow: { collections: Record<string, Scope>; assets: Record<string, Scope>; brands: Record<string, Scope> };
  hidden: string[];
  projects: ProjectRef[];
  /** What the organization may use, of what its limits can switch off; null is everything. */
  features: Feature[] | null;
  /** Features turned off in this project (Settings, Features; lib/features.ts): what they bring is left out. */
  off: string[];
  /** Where to take a plan: an admin's, while the organization is on the server's own limits (BILLING_URL). */
  upgrade: string | null;
  /** Where an organization's admin manages its plan (BILLING_URL), on a plan or not; null for everyone else. */
  billing: string | null;
  /** Where a brand gets kept in a Git repository (GIT_CONNECT_URL, lib/git.ts): a project admin's, when the server has a Git integration. */
  git: string | null;
  /** The server's assistant's endpoints (ASSISTANT_URL), which answer questions about the library; null without one. */
  assistant: string | null;
  /** The server's brand book importer's endpoints (BRAND_IMPORT_URL), a PDF into a draft brand; null without one. */
  brandImport: string | null;
  /** This server runs BrandHub (HUB_URL). */
  hub: boolean;
  /** Where BrandHub shows the project's brands, private ones too (lib/hub.ts hubHome); null without HUB_URL. */
  hubUrl: string | null;
  /** The operator's word to the organization's admins, shown across the top of the app (lib/settings.ts, notice). */
  notice: { text: string; href: string | null } | null;
  /** An organization that opened the domain of their address, which they may join able to read (lib/core/email-domains.ts). */
  /** Where Help's "Send feedback" writes (EMAIL_REPLY_TO) and the version running; null without one, or for nobody. */
  feedback: { email: string; version: string } | null;
  joinable: { organization: { id: string; name: string }; domain: string } | null;
  auth: { signUp: boolean; setupToken: boolean; open: boolean; oidc: { name: string; domain?: string } | null; google: boolean; sso: boolean; anonymous: Scope | null; passwordReset: boolean; serverEmail: boolean; captcha: "turnstile" | "pow" | null; turnstile: string | null; legal?: Legal | null };
};

/** The operator's terms and privacy policy, which making an account agrees to. */
export type Legal = { terms: string | null; privacy: string | null };

/** Go somewhere and redraw it from the server: after signing in or out, or switching project, every page's data is someone else's. */
export function useGo() {
  const router = useRouter();
  return (path: string) => {
    router.push(path);
    router.refresh();
  };
}

let channel: BroadcastChannel | null | undefined;
/** Where a tab says it switched project. One per tab: a channel never hears its own messages, so a tab never hears itself. */
export const projectChannel = () =>
  channel === undefined ? (channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("artbucket:project")) : channel;

/** The project cookie as this tab last wrote or saw it: a change it didn't make was made in another tab. */
let known: string | undefined;

/** The cookie lib/core/access.ts reads to pick the project. A year: it is a preference, not a secret. */
export function pickProject(id: string) {
  document.cookie = `ab_project=${id}; path=/; max-age=31536000; samesite=lax`;
  known = id;
  projectChannel()?.postMessage(id);
}

/**
 * The project another tab switched this browser to since this tab last
 * looked, or null. The cookie is shared, so every request this tab makes
 * already goes there.
 */
export function switchedElsewhere(): string | null {
  const now = document.cookie.match(/(?:^|;\s*)ab_project=([^;]*)/)?.[1];
  if (!now || now === known) return null;
  known = now;
  return now;
}

/** Signs out, then goes to `to`; an invitation passes its own page, so it isn't lost. Offline, it stays and says so. */
export async function signOut(go: (path: string) => void, to = "/login") {
  const res = await fetch("/api/auth/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(
    () => null,
  );
  if (!res?.ok) {
    toast.error("Couldn't sign you out", { description: "Check the connection and try again." });
    return;
  }
  go(to);
}

const initials = (s: string) =>
  s
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");

/**
 * The sidebar's top: the mark, the project you are in and its
 * organization. Opens onto every project you can switch to, grouped by
 * organization, and making a new one.
 */
export function ProjectSwitcher({ me }: { me: Me }) {
  const router = useRouter();
  // The old project stays on screen until the new one arrives: say it's on its way.
  const [pending, start] = useTransition();
  const [making, setMaking] = useState<"project" | "organization" | null>(null);
  const madeKind = useKept(making);
  const { isMobile } = useSidebar();
  const orgs = new Map<string, { org: Ref; projects: ProjectRef[] }>();
  for (const w of me.projects) {
    const o = orgs.get(w.organization.id) ?? { org: w.organization, projects: [] };
    o.projects.push(w);
    orgs.set(w.organization.id, o);
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton size="lg" className="data-[state=open]:bg-sidebar-accent gap-3" aria-busy={pending || undefined}>
            <BrandMark className="max-w-8" />
            <span className="grid min-w-0 flex-1 text-left leading-tight">
              <span className="truncate font-semibold tracking-tight">{me.project.name}</span>
              <span className="text-muted-foreground truncate text-xs">{me.project.organization.name}</span>
            </span>
            {pending ? (
              <Spinner className="text-muted-foreground ml-auto" aria-label="Switching project" />
            ) : (
              <IconSelector className="text-muted-foreground ml-auto" />
            )}
          </SidebarMenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-64" side={isMobile ? "bottom" : "right"} align="start">
          {[...orgs.values()].map(({ org, projects }, i) => (
            <DropdownMenuGroup key={org.id}>
              {i > 0 && <DropdownMenuSeparator />}
              <DropdownMenuLabel className="text-muted-foreground flex items-center gap-1.5 text-xs font-normal">
                <IconBuilding className="size-3.5" /> {org.name}
              </DropdownMenuLabel>
              {projects.map((w) => (
                <DropdownMenuItem
                  key={w.id}
                  onSelect={() =>
                    w.id !== me.project.id &&
                    start(() => {
                      pickProject(w.id);
                      router.push("/");
                      router.refresh();
                    })
                  }
                >
                  <span className="bg-muted text-muted-foreground flex size-5 items-center justify-center rounded text-2xs font-semibold uppercase">
                    {w.name[0]}
                  </span>
                  <span className="truncate">{w.name}</span>
                  {w.id === me.project.id && <IconCheck className="ml-auto" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ))}
          {(can(me, "organization.manage") || me.user) && <DropdownMenuSeparator />}
          {can(me, "organization.manage") && (
            <DropdownMenuItem onSelect={() => setMaking("project")}>
              <IconPlus /> New project in {me.project.organization.name}
            </DropdownMenuItem>
          )}
          {me.user && (
            <DropdownMenuItem onSelect={() => setMaking("organization")}>
              <IconBuilding /> New organization
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {madeKind && <MakeDialog kind={madeKind} open={!!making} org={me.project.organization.name} onClose={() => setMaking(null)} />}
    </>
  );
}

/** Name a new project or organization, then go into it. */
export function MakeDialog({ kind, org, open = true, onClose }: { kind: "project" | "organization"; org?: string; open?: boolean; onClose: () => void }) {
  const id = useId();
  const go = useGo();
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
            if (!name) return;
            setBusy(true);
            const made = await send("POST", kind === "project" ? "/api/v1/projects" : "/api/v1/organizations", { name });
            setBusy(false);
            if (!made) return;
            toast.success(`Made ${name}`);
            pickProject(kind === "project" ? made.id : made.project.id);
            onClose();
            go("/");
          }}
        >
          <DialogHeader>
            <DialogTitle>{kind === "project" ? "New project" : "New organization"}</DialogTitle>
            <DialogDescription>
              {kind === "project"
                ? `A separate library in ${org}. Its admins can open it.`
                : "With a first project. You are its admin."}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={id}>Name</Label>
            <Input id={id} name="name" required maxLength={80} autoFocus placeholder={kind === "project" ? "Autumn campaign" : "Acme Studio"} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {kind === "project" ? "Make project" : "Make organization"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Help, in the account menu and the command palette. The docs and the
 * project's issues name the product, so a white-labeled one leaves them out,
 * as its sign-in leaves out the product's pitch. Feedback goes to whoever runs
 * the server, when they gave an address, with the page and version filled in.
 */
export function useHelp(me: Me | null) {
  const brand = useBrand();
  const own = !brand.custom;
  const to = me?.feedback;
  return {
    docs: own ? DOCS_URL : null,
    issues: own ? `${PROJECT_URL}/issues/new/choose` : null,
    feedback: to
      ? () => {
          const subject = encodeURIComponent(`Feedback on ${brand.name}`);
          const body = encodeURIComponent(`\n\n--\nPage: ${location.href}\nVersion: ${to.version}`);
          location.href = `mailto:${to.email}?subject=${subject}&body=${body}`;
        }
      : null,
  };
}

/** The sidebar's foot: who you are, settings, theme, help and signing out; or signing in, for nobody, back to this page. */
export function AccountMenu({ me, openShortcuts }: { me: Me; openShortcuts: () => void }) {
  const { isMobile, setOpenMobile } = useSidebar();
  const go = useGo();
  const pathname = usePathname();
  const params = useSearchParams();
  const help = useHelp(me);
  if (!me.user) {
    const here = `${pathname}${params.size ? `?${params}` : ""}`;
    return (
      <SidebarMenuButton asChild tooltip="Sign in">
        <Link href={here === "/" ? "/login" : `/login?next=${encodeURIComponent(here)}`}>
          <IconLogin /> <span>Sign in</span>
        </Link>
      </SidebarMenuButton>
    );
  }
  const who = me.user.name || me.user.email;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton className="data-[state=open]:bg-sidebar-accent" tooltip={who}>
          {/* A little wider than an icon, pulled left so its centre lines up with the icons above. */}
          <span className="bg-muted -ml-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold">
            {initials(who)}
          </span>
          <span className="truncate">{who}</span>
          <IconSelector className="text-muted-foreground ml-auto" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-60" side={isMobile ? "top" : "right"} align="end">
        <DropdownMenuLabel className="grid font-normal">
          <span className="truncate font-medium">{who}</span>
          <span className="text-muted-foreground truncate text-xs">{me.user.email}</span>
          <span className="text-muted-foreground truncate text-xs">
            {me.scope ? `${roleName(me.scope)} in ${me.project.name}` : `Some of ${me.project.name}`}
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings/account/profile" onClick={() => setOpenMobile(false)}>
            <IconUser /> Profile
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/settings" onClick={() => setOpenMobile(false)}>
            <IconSettings /> Settings
            <DropdownMenuShortcut className="flex gap-1 tracking-normal">
              <Kbd keys={["G"]} />
              <Kbd keys={["S"]} />
            </DropdownMenuShortcut>
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <IconSunMoon /> Theme
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <ThemeItems />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <IconHelp /> Help
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">
            {help.docs && (
              <DropdownMenuItem asChild>
                <ExternalLink href={help.docs}>
                  <IconBook2 /> Docs
                </ExternalLink>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onSelect={() => {
                setOpenMobile(false);
                openShortcuts();
              }}
            >
              <IconKeyboard /> Keyboard shortcuts
              <DropdownMenuShortcut className="tracking-normal">
                <Kbd keys={["?"]} />
              </DropdownMenuShortcut>
            </DropdownMenuItem>
            {help.issues && (
              <DropdownMenuItem asChild>
                <ExternalLink href={help.issues}>
                  <IconBug /> Report an issue
                </ExternalLink>
              </DropdownMenuItem>
            )}
            {help.feedback && (
              <DropdownMenuItem onSelect={help.feedback}>
                <IconMessage /> Send feedback
              </DropdownMenuItem>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void signOut(go)}>
          <IconLogout /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
