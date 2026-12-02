import type {
	CastAddMessage,
	LinkAddMessage,
	UserDataAddMessage,
	UserNameProof,
	VerificationAddAddressMessage,
} from "@farcaster/core";

export type {
	CastAddMessage,
	LinkAddMessage,
	UserDataAddMessage,
	UserNameProof,
	VerificationAddAddressMessage,
};

export type PaginatedMessagesResponse<T> = {
	messages: T[];
	nextPageToken?: string;
};
