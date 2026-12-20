import { ControllerRuntime } from '../cluster/controller';
import { Global, Module, Logger } from '@nestjs/common';
import { CONFIG } from '../config/config.loader';
import { ModuleConfig } from '../config/config.types';
import { RUNTIME_PROVIDER, RuntimeProvider } from './runtime-provider.interface';
import { MicrosandboxRuntimeProvider } from './microsandbox.runtime-provider';
import { DockerRuntimeProvider } from './docker.runtime-provider';

@Global()
@Module({
  providers: [
    {
      provide: RUNTIME_PROVIDER,
      inject: [CONFIG],
      useFactory: (config: ModuleConfig): RuntimeProvider => {
        if (config.cluster?.role === 'control-plane')
          return new ControllerRuntime(
            config.cluster,
            config.ingress?.defaultUpstreamPort ?? 80,
          );
        const logger = new Logger('RuntimeModule');
        const type = config.runtime.type;
        logger.log(`Selected runtime backend: ${type}`);
        switch (type) {
          case 'microsandbox':
            return new MicrosandboxRuntimeProvider();
          case 'docker':
            return new DockerRuntimeProvider(config);
          default:
            throw new Error(`Unknown runtime.type: ${type}`);
        }
      },
    },
  ],
  exports: [RUNTIME_PROVIDER],
})
export class RuntimeModule {}
