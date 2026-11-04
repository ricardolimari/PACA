import { HttpException, HttpStatus } from '@nestjs/common';
import { join } from 'node:path';
import { pacaConfig } from '../config/paca.config';
import { uploadSpaceProblem } from '../protheus/disk-retention';

interface UploadReqLike {
  headers?: Record<string, string | string[] | undefined>;
  uploadSpaceChecked?: boolean;
}

/**
 * Chamado no `destination` do multer (uma vez por requisição): recusa o upload com 507 e mensagem clara
 * quando a pasta de trabalho não tem espaço para o arquivo (e o que sai de dentro de um ZIP).
 */
export function uploadSpaceError(req: UploadReqLike): Error | null {
  if (req.uploadSpaceChecked) return null;
  req.uploadSpaceChecked = true;
  const raw = req.headers?.['content-length'];
  const length = Number(Array.isArray(raw) ? raw[0] : raw) || 0;
  const problem = uploadSpaceProblem(
    length,
    join(pacaConfig.workDir, 'uploads'),
  );
  return problem
    ? new HttpException(problem, HttpStatus.INSUFFICIENT_STORAGE)
    : null;
}
