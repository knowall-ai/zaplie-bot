// userService.ts

import { TeamsChannelAccount } from 'botbuilder';
import { ensurePerson } from './peopleDirectory';

export class UserService {
  private static instance: UserService;
  private constructor() {}

  // Private variable to hold the current user
  private currentUser: User;

  public static getInstance(): UserService {
    if (!UserService.instance) {
      UserService.instance = new UserService();
    }
    return UserService.instance;
  }

  // Setter function to update the current user
  public setCurrentUser(user: User) {
    this.currentUser = user;
  }

  // Getter function to access the current user
  public getCurrentUser(): User {
    return this.currentUser;
  }

  /**
   * Resolves the turn's sender in Zaplie's people directory. The call only
   * adds the person to the directory on their first turn; nothing is created
   * in LNbits and no balance is minted. An admin gives them an Allowance
   * wallet in Settings, and the opening allowance is paid from the Fund
   * wallet by the allowance extension.
   *
   * The returned user's `allowanceWallet` is null until an admin has linked
   * one; commands that spend check for it.
   */
  public async ensureUserSetup(
    teamsChannelAccount: TeamsChannelAccount,
  ): Promise<User> {
    const { user } = await ensurePerson({
      aadObjectId: teamsChannelAccount.aadObjectId,
      displayName: teamsChannelAccount.name,
      email: teamsChannelAccount.email,
    });
    this.setCurrentUser(user);
    return user;
  }
}
