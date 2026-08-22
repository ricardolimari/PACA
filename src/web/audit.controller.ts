import { Controller, Get } from '@nestjs/common';
import { AuditLogService } from '../persistence';

@Controller('api/audit')
export class AuditController {
  constructor(private readonly audit: AuditLogService) {}

  @Get()
  list() {
    return this.audit.list();
  }
}
