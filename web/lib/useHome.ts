'use client';

import type { HomeData, HomeState } from './types';
import { useApi } from './useApi';

// /api/home for `date` (null = today). Bump `refresh` to reload now.
export function useHome(date: string | null, refresh = 0): HomeState {
  return useApi<HomeData>(`/api/home${date ? `?date=${date}` : ''}`, refresh);
}
