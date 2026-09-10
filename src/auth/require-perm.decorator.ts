import { SetMetadata } from '@nestjs/common';
import type { Permission } from './roles';

export const REQUIRE_PERM_KEY = 'paca.requirePerm';
export const IS_PUBLIC_KEY = 'paca.isPublic';

/** Exige a permissão informada além da autenticação. */
export const RequirePerm = (perm: Permission) =>
  SetMetadata(REQUIRE_PERM_KEY, perm);

/** Marca a rota como pública (sem exigir token). */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
