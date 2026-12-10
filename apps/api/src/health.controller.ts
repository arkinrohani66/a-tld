import { Controller, Get } from '@nestjs/common';

export interface HealthPayload {
  status: 'ok';
  service: 'tld-api';
  phase: '0-B';
}

@Controller('health')
export class HealthController {
  @Get()
  getHealth(): HealthPayload {
    return {
      status: 'ok',
      service: 'tld-api',
      phase: '0-B',
    };
  }
}
