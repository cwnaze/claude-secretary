'use client';

import type { HomeData, HomeState } from './types';
import { useApi } from './useApi';

// /api/home for `date` (null = today).
export function useHome(date: string | null): HomeState {
  return useApi<HomeData>(`/api/home${date ? `?date=${date}` : ''}`);
}
