import { HttpException } from '@nestjs/common';
import { uploadSpaceError } from './upload-space';

describe('uploadSpaceError', () => {
  it('upload que cabe: sem erro; checa só uma vez por requisição', () => {
    const req = { headers: { 'content-length': '1024' } };
    expect(uploadSpaceError(req)).toBeNull();
    // 2ª chamada na mesma requisição (vários arquivos): não repete a checagem
    expect(uploadSpaceError(req)).toBeNull();
  });

  it('upload maior que o espaço: 507 com a mensagem para o operador', () => {
    const req = { headers: { 'content-length': String(2 ** 60) } };
    const err = uploadSpaceError(req);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(507);
    expect((err as HttpException).message).toMatch(/Sem espaço/);
  });
});
