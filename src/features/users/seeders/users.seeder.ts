import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcryptjs';
import { Model } from 'mongoose';
import { rejectLegacySeed } from '@/commands/seed/services/seed.service';
import { Role } from '@/common/enums/role.enum';
import { UserFactory } from '../factories/user.factory';
import { User } from '../interfaces/user.interface';

@Injectable()
export class UsersSeeder {
  private readonly logger = new Logger(UsersSeeder.name);

  constructor(
    @InjectModel('User')
    private readonly userModel: Model<User>,
  ) {}

  async run(limit?: number): Promise<void> {
    rejectLegacySeed();
    // Wildcard user
    const wildcardUserEmail = 'developer@example.com';
    const wildcardUserPassword = 'dev123';

    const existingUser = await this.userModel.findOne({ email: wildcardUserEmail }).exec();

    if (!existingUser) {
      await this.userModel.create({
        name: 'Wildcard User',
        email: wildcardUserEmail,
        password: await bcrypt.hash(wildcardUserPassword, 10),
        roles: [Role.SYSTEM_ADMIN],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      this.logger.log('Legacy demonstration user created; credentials intentionally not logged.');
    } else {
      this.logger.log('Legacy demonstration user already exists.');
    }

    const amount = limit && limit > 0 ? limit : 25;
    const users = await Promise.all(
      UserFactory.makeMany(amount).map(async (user) => ({
        ...user,
        password: await bcrypt.hash(user.password, 10),
      })),
    );
    await this.userModel.insertMany(users);

    this.logger.log(`✔ Created ${amount} user(s).`);
  }
}
