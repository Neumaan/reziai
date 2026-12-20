import { readDatabaseDeployment } from '@resume-studio/config/deployment'

export const settings = readDatabaseDeployment({ APP_ENVIRONMENT: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL })
