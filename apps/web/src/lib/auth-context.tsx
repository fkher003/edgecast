'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  type AuthResponse,
  type ChannelDto,
  type UserDto,
  controlPlaneApi,
} from './api';

interface AuthContextValue {
  accessToken: string | null;
  user: UserDto | null;
  channel: ChannelDto | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<AuthResponse>;
  register: (input: {
    email: string;
    password: string;
    displayName: string;
    slug?: string;
  }) => Promise<AuthResponse>;
  logout: () => Promise<void>;
  setChannel: (ch: ChannelDto) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [user, setUser] = useState<UserDto | null>(null);
  const [channel, setChannel] = useState<ChannelDto | null>(null);
  const [loading, setLoading] = useState(true);

  const applyAuth = useCallback((res: AuthResponse) => {
    setAccessToken(res.accessToken);
    setUser(res.user);
    setChannel(res.channel);
  }, []);

  useEffect(() => {
    let active = true;
    controlPlaneApi
      .refresh()
      .then((res) => {
        if (active) applyAuth(res);
      })
      .catch(() => {
        // Not logged in — guest mode is valid for Watch page
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applyAuth]);

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await controlPlaneApi.login({ email, password });
      applyAuth(res);
      return res;
    },
    [applyAuth],
  );

  const register = useCallback(
    async (input: {
      email: string;
      password: string;
      displayName: string;
      slug?: string;
    }) => {
      const res = await controlPlaneApi.register(input);
      applyAuth(res);
      return res;
    },
    [applyAuth],
  );

  const logout = useCallback(async () => {
    try {
      await controlPlaneApi.logout();
    } finally {
      setAccessToken(null);
      setUser(null);
      setChannel(null);
    }
  }, []);

  return (
    <AuthContext.Provider
      value={{
        accessToken,
        user,
        channel,
        loading,
        login,
        register,
        logout,
        setChannel,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
