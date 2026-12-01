'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Radio, LayoutDashboard, LogOut, LogIn } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';

export function Navbar() {
  const pathname = usePathname();
  const { user, channel, logout } = useAuth();

  return (
    <header className="sticky top-0 z-30 border-b border-zinc-800/80 bg-[#0d1117]/90 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight text-white">
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Radio className="h-4 w-4" />
            </span>
            <span>EdgeCast</span>
          </Link>

          <nav className="flex items-center gap-1 text-sm">
            <Link
              href="/c/demo"
              className={`rounded-md px-3 py-1.5 transition ${
                pathname?.startsWith('/c/')
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100'
              }`}
            >
              Watch Demo
            </Link>
            <Link
              href="/studio"
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 transition ${
                pathname === '/studio'
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100'
              }`}
            >
              <LayoutDashboard className="h-3.5 w-3.5" />
              Studio
            </Link>
          </nav>
        </div>

        <div className="flex items-center gap-3 text-sm">
          {user ? (
            <>
              <span className="hidden text-zinc-400 sm:inline">
                {user.displayName}{' '}
                {channel && (
                  <Link
                    href={`/c/${channel.slug}`}
                    className="font-mono text-xs text-emerald-400 hover:underline"
                  >
                    /c/{channel.slug}
                  </Link>
                )}
              </span>
              <button
                type="button"
                onClick={() => void logout()}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign out
              </button>
            </>
          ) : (
            <Link
              href="/studio"
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400"
            >
              <LogIn className="h-3.5 w-3.5" />
              Sign in / Studio
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}
