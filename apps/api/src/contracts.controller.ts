import { Controller, Get } from '@nestjs/common';
import {
  API_CONTRACT_VERSION,
  TLD_CONTRACTS_PACKAGE_NAME,
  TLD_CONTRACTS_VERSION,
} from '@tld/contracts';

export interface ContractsPayload {
  packageName: string;
  version: string;
  apiContractVersion: number;
}

@Controller('contracts')
export class ContractsController {
  @Get()
  getContracts(): ContractsPayload {
    return {
      packageName: TLD_CONTRACTS_PACKAGE_NAME,
      version: TLD_CONTRACTS_VERSION,
      apiContractVersion: API_CONTRACT_VERSION,
    };
  }
}
