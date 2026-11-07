import { Module } from '@nestjs/common';
import { PersistenceModule } from '../persistence/persistence.module';
import { AgentTokenService } from './agent-token.service';
import { AgentsRepository } from './agents.repository';
import { AgentInfoController, AgentsController } from './agents.controller';
import { RemoteProxyController } from './remote-proxy.controller';

/** Modo agente (token de pareamento) + cadastro e proxy de servidores remotos no principal. */
@Module({
  imports: [PersistenceModule],
  controllers: [AgentInfoController, AgentsController, RemoteProxyController],
  providers: [AgentTokenService, AgentsRepository],
  exports: [AgentTokenService, AgentsRepository],
})
export class AgentModule {}
