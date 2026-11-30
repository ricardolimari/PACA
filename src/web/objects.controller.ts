import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { ObjectInspectorService } from '../protheus/object-inspector.service';

/** Traduz o que o advpls devolve para a linguagem do operador. */
export function explainInspectorError(message: string): string {
  if (/MS_DBGPSWADM/i.test(message)) {
    return 'O AppServer recusou o usuário/senha TDS salvos em Configurações. Peça a um administrador para conferir as credenciais do compila.';
  }
  if (/n[ãa]o respondeu|a tempo/i.test(message)) {
    return `${message} Confira se o AppServer do compila está no ar.`;
  }
  return message;
}

@Controller('api/rpo')
export class ObjectsController {
  constructor(private readonly inspector: ObjectInspectorService) {}

  /**
   * Lista os objetos do RPO do compila (Inspetor de Objetos). POST porque abre
   * conexão com o AppServer usando as credenciais TDS salvas — operador ou
   * admin (permissão "operate"), não basta estar autenticado.
   */
  @Post('objects')
  async objects(
    @Body()
    body: {
      environmentId?: string;
      refresh?: boolean;
      includeTres?: boolean;
    } = {},
  ) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    try {
      const result = await this.inspector.list(environmentId, {
        refresh: Boolean(body.refresh),
        includeTres: Boolean(body.includeTres),
      });
      return { ok: true, ...result };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      throw new BadRequestException(explainInspectorError(message));
    }
  }

  /** Lista as funções do RPO do compila (Inspetor de Funções); mesma permissão do Inspetor de Objetos. */
  @Post('functions')
  async functions(
    @Body() body: { environmentId?: string; refresh?: boolean } = {},
  ) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    try {
      const result = await this.inspector.listFunctions(environmentId, {
        refresh: Boolean(body.refresh),
      });
      return { ok: true, ...result };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      throw new BadRequestException(explainInspectorError(message));
    }
  }
}
